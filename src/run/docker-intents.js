import { isDeepStrictEqual } from 'node:util';
import Ajv from 'ajv';
import { RunError } from './errors.js';

// Docker's words live here and in docker.js. The core asks for neutral resources. This module turns
// one request into an intent: the exact Docker API request that `create` will send. An engine that
// serves the same API, such as Podman, plans with a dialect that holds only what it does differently.

export const fullId = /^[a-f0-9]{64}$/;
export const objectName = /^workbench-run-[a-f0-9-]{36}-[a-f0-9-]{36}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
const loopback = '127.0.0.1';

const size = { type: 'string', pattern: '^[1-9][0-9]{0,5}[kmg]$' };
const count = { type: 'integer', minimum: 0, maximum: 2 ** 31 - 1 };
const ulimit = {
  type: 'object', additionalProperties: false, required: ['soft', 'hard'], properties: { soft: count, hard: count },
};

/**
 * `engineOptions.docker` for one workload. An allow-list of tuning that cannot weaken a safety rule:
 * it holds no way to name a privilege, a namespace, a capability, a host path, a device, a
 * publication or a label. Anything not listed is refused.
 */
export const dockerEngineOptions = Object.freeze({
  type: 'object', additionalProperties: false,
  properties: {
    memory: size,
    shmSize: size,
    cpus: { type: 'number', exclusiveMinimum: 0, maximum: 1024 },
    pidsLimit: { type: 'integer', minimum: 1, maximum: 4_194_304 },
    ulimits: {
      type: 'object', additionalProperties: false,
      properties: { core: ulimit, memlock: ulimit, nofile: ulimit, nproc: ulimit, stack: ulimit },
    },
    tmpfs: {
      type: 'object', maxProperties: 16,
      propertyNames: { pattern: '^(?:/(?!\\.{1,2}(?:/|$))[A-Za-z0-9._-]+)+$' },
      additionalProperties: { type: 'object', additionalProperties: false, properties: { size } },
    },
    platform: { type: 'string', pattern: '^linux/[a-z0-9]+(?:/[a-z0-9]+)?$' },
    stopSignal: { enum: ['SIGTERM', 'SIGINT', 'SIGQUIT', 'SIGHUP', 'SIGUSR1', 'SIGUSR2'] },
    user: { type: 'string', pattern: '^[a-z0-9_][a-z0-9_-]{0,31}(?::[a-z0-9_][a-z0-9_-]{0,31})?$' },
  },
});

const refuse = (message) => { throw new RunError('ENGINE_REQUEST', message); };
const isMap = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string' && !item.includes('\0'));
const only = (value, keys) => isMap(value) && Object.keys(value).every((key) => keys.includes(key));
const compact = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
const portNumber = (value) => Number.isInteger(value) && value >= 1 && value <= 65535;
const bytes = (text) => Number(text.slice(0, -1)) * 1024 ** ('kmg'.indexOf(text.at(-1)) + 1);


/** What Docker itself needs. Another engine's dialect replaces only the entries that differ. */
export const dockerDialect = Object.freeze({
  engine: 'docker', label: 'Docker', engineOptions: dockerEngineOptions,
  // Publications on the run network bind loopback even if a request names no address.
  networkOptions: Object.freeze({
    'com.docker.network.bridge.host_binding_ipv4': loopback,
    'com.docker.network.bridge.gateway_mode_ipv4': 'nat',
  }),
  health: (check) => check,
  mountField: 'Mounts',
  mountable: () => true,
  mounts: (list) => ({
    Mounts: list.map(({ volume, target, readOnly, noCopy }) => ({
      Type: 'volume', Source: volume, Target: target, ReadOnly: readOnly ?? false,
      VolumeOptions: { NoCopy: noCopy ?? false },
    })),
  }),
  safeMount: (mount) => mount?.Type === 'volume' && objectName.test(mount.Source),
});

/** The planner and the intent check of one engine that serves the Docker API. */
export function intentPlanner(dialect) {
  const { engine, label } = dialect;
  const validOptions = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictTypes: false })
    .compile(dialect.engineOptions);

  function labels(marks) {
    if (!isMap(marks) || !Object.values(marks).every((value) => typeof value === 'string')) {
      refuse(`${label} needs the ownership marks of every object it creates.`);
    }
    return { ...marks };
  }

  function healthcheck(health) {
    if (health === undefined) return { Test: ['NONE'] };
    const { argv, interval, timeout, startPeriod, startInterval, retries } = health;
    const times = [interval, timeout, startPeriod, startInterval, retries];
    if (!only(health, ['argv', 'interval', 'timeout', 'startPeriod', 'startInterval', 'retries']) || !strings(argv) ||
        !times.every((value) => value === undefined || (Number.isSafeInteger(value) && value >= 0))) {
      refuse(`${label} runs a health command given as an argv list, with times in nanoseconds.`);
    }
    return compact({
      Test: ['CMD', ...argv], Interval: interval, Timeout: timeout, StartPeriod: startPeriod, StartInterval: startInterval,
      Retries: retries,
    });
  }

  // Each option has one place in the request. None of them is a field the request already sets.
  function tuning(options = {}) {
    if (!validOptions(options)) {
      const [{ instancePath, keyword, params }] = validOptions.errors;
      const field = [instancePath.slice(1), keyword === 'additionalProperties' ? params.additionalProperty : undefined]
        .filter(Boolean).join('/');
      throw new RunError('ENGINE_OPTIONS', `${label} does not accept the engine option "${field}".`);
    }
    const { memory, shmSize, cpus, pidsLimit, ulimits, tmpfs, platform, stopSignal, user } = options;
    return {
      platform,
      config: compact({ User: user, StopSignal: stopSignal }),
      host: compact({
        Memory: memory && bytes(memory), NanoCpus: cpus && Math.round(cpus * 1e9), PidsLimit: pidsLimit,
        ShmSize: shmSize && bytes(shmSize),
        Ulimits: ulimits && Object.entries(ulimits).map(([name, { soft, hard }]) => ({ Name: name, Soft: soft, Hard: hard })),
        Tmpfs: tmpfs && Object.fromEntries(Object.entries(tmpfs)
          .map(([target, { size: limit }]) => [target, limit ? `size=${bytes(limit)}` : ''])),
      }),
    };
  }

  const workloadFields = ['kind', 'name', 'marks', 'image', 'argv', 'entrypoint', 'env', 'network', 'mounts', 'endpoints',
    'health', 'engineOptions'];

  function workload(request) {
    const { name, marks, image, argv, entrypoint, env = {}, network, mounts = [], endpoints = [], health } = request;
    if (!only(request, workloadFields)) refuse(`${label} was asked for a workload field it does not know.`);
    if (!imageId.test(image ?? '')) refuse(`${label} runs a workload from the exact ID of a local image.`);
    if (!only(network, ['id', 'aliases']) || !fullId.test(network.id ?? '') || !strings(network.aliases ?? [])) {
      refuse(`${label} attaches a workload to the run network by its exact ID, and to no other network.`);
    }
    if (![argv, entrypoint].every((list) => list === undefined || strings(list)) || !isMap(env)) {
      refuse(`${label} needs the command as argv lists and the environment as a map.`);
    }
    if (!Array.isArray(mounts) || !mounts.every((mount) => only(mount, ['volume', 'target', 'readOnly', 'noCopy']) &&
        objectName.test(mount.volume ?? '') && typeof mount.target === 'string' && mount.target.startsWith('/') &&
        dialect.mountable(mount))) {
      refuse(`${label} mounts only run volumes named by exact ID. A host path is refused.`);
    }
    if (!Array.isArray(endpoints) || !endpoints.every((endpoint) => only(endpoint, ['target', 'protocol', 'host', 'port']) &&
        portNumber(endpoint.target) && ['tcp', 'udp'].includes(endpoint.protocol) && endpoint.host === loopback &&
        (endpoint.port === 'auto' || portNumber(endpoint.port)))) {
      refuse(`${label} publishes an endpoint on 127.0.0.1 only.`);
    }
    const bindings = Object.fromEntries(endpoints.map(({ target, protocol, port }) => [
      `${target}/${protocol}`, [{ HostIp: loopback, HostPort: port === 'auto' ? '' : String(port) }],
    ]));
    if (Object.keys(bindings).length !== endpoints.length) refuse(`${label} publishes each workload port once.`);
    const { platform, config, host } = tuning(request.engineOptions);
    return compact({
      engine, kind: 'workload', name, platform,
      body: compact({
        Image: image, Labels: labels(marks), Cmd: argv, Entrypoint: entrypoint,
        Env: Object.entries(env).map(([key, setting]) => `${key}=${setting}`),
        Healthcheck: dialect.health(healthcheck(health)),
        ExposedPorts: Object.fromEntries(Object.keys(bindings).map((key) => [key, {}])),
        HostConfig: {
          NetworkMode: network.id, PortBindings: bindings, ...dialect.mounts(mounts), ...host,
        },
        NetworkingConfig: { EndpointsConfig: { [network.id]: { NetworkID: network.id, Aliases: network.aliases ?? [] } } },
        ...config,
      }),
      // Run values. The journal keeps a digest of each in place of the value.
      sealed: ['body.Cmd', 'body.Entrypoint', 'body.Env', 'body.Healthcheck'],
    });
  }

  const planners = {
    // The private network of one run.
    network: ({ name, marks }) => ({
      engine, kind: 'network', name,
      body: { Name: name, Driver: 'bridge', EnableIPv6: false, Labels: labels(marks), Options: { ...dialect.networkOptions } },
    }),
    volume: ({ name, marks }) => ({
      engine, kind: 'volume', name, body: { Name: name, Driver: 'local', Labels: labels(marks) },
    }),
    workload,
  };

  /** Turns one neutral resource request into this engine's intent for it. It reaches nothing. */
  function planIntent(request) {
    if (!isMap(request) || !Object.hasOwn(planners, request.kind)) refuse(`${label} creates a network, a volume or a workload.`);
    if (!objectName.test(request.name ?? '')) refuse(`${label} needs the exact run-scoped name of the object.`);
    if (request.kind !== 'workload' && !only(request, ['kind', 'name', 'marks'])) {
      refuse(`${label} was asked for a ${request.kind} field it does not know.`);
    }
    return planners[request.kind](request);
  }

  const hostFields = ['NetworkMode', 'PortBindings', dialect.mountField, 'Memory', 'NanoCpus', 'PidsLimit', 'ShmSize', 'Ulimits',
    'Tmpfs'];
  const bodyFields = ['Image', 'Labels', 'Cmd', 'Entrypoint', 'Env', 'Healthcheck', 'ExposedPorts', 'HostConfig',
    'NetworkingConfig', 'User', 'StopSignal'];

  // A workload intent cannot be planned again from itself, so its safety rules are checked field by field.
  function safeWorkload({ body, platform }) {
    const host = body?.HostConfig;
    const network = host?.NetworkMode;
    return only(body, bodyFields) && only(host, hostFields) && imageId.test(body.Image) && isMap(body.Labels) &&
      fullId.test(network ?? '') && isDeepStrictEqual(Object.keys(body.NetworkingConfig?.EndpointsConfig ?? {}), [network]) &&
      body.NetworkingConfig.EndpointsConfig[network].NetworkID === network &&
      Array.isArray(host[dialect.mountField]) && host[dialect.mountField].every(dialect.safeMount) &&
      isMap(host.PortBindings) && Object.values(host.PortBindings).every((list) => Array.isArray(list) && list.length === 1 &&
        list[0]?.HostIp === loopback && /^\d*$/.test(list[0].HostPort)) &&
      isDeepStrictEqual(Object.keys(body.ExposedPorts ?? {}), Object.keys(host.PortBindings)) &&
      (platform === undefined || validOptions({ platform }));
  }

  /**
   * Confirms that an intent is one `planIntent` could have made, before anything is sent. A network or
   * volume intent must equal the plan of its own name and marks. A workload intent must keep every
   * safety rule: an exact network, run volumes only, loopback publications and no field off the list.
   */
  function checkIntent(intent) {
    const { engine: claimed, kind, name, body } = intent ?? {};
    const known = claimed === engine && Object.hasOwn(planners, kind) && objectName.test(name ?? '') && isMap(body);
    const safe = known && (kind === 'workload'
      ? only(intent, ['engine', 'kind', 'name', 'platform', 'body', 'sealed']) && safeWorkload(intent)
      : isDeepStrictEqual(intent, planners[kind]({ name, marks: body.Labels })));
    if (!safe) throw new RunError('ENGINE_REQUEST', `${label} creates only what its own plan describes.`);
    return intent;
  }

  return { planIntent, checkIntent };
}

export const { planIntent, checkIntent } = intentPlanner(dockerDialect);
