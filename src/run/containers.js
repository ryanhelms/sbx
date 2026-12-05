import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { DiscoveryError } from '../errors.js';
import { RunError } from './errors.js';

function unsupported(message, location) {
  throw new DiscoveryError('RUN_UNSUPPORTED', message, location);
}

function orderedWorkloads(plan) {
  const workloads = plan.workloads.filter(({ active, run }) => active && ['container', 'native'].includes(run));
  const byId = new Map(workloads.map((workload) => [workload.id, workload]));
  const skipped = new Set(plan.jobs.filter(({ status }) => status === 'skipped').map(({ id }) => id));
  for (const workload of workloads) {
    if (skipped.has(workload.id)) continue;
    if (workload.run !== 'container' || workload.build || workload.role !== 'long-running') {
      unsupported('This supervisor starts only long-running workloads using preloaded container images.', workload.location);
    }
    for (const edge of [...workload.dependencies, ...workload.references]) {
      if (!skipped.has(edge.effectiveTarget ?? edge.target) && edge.condition !== 'started') {
        unsupported('This supervisor can enforce only started dependencies.', edge.location);
      }
    }
  }
  const ordered = [];
  const queued = new Set(skipped);
  function add(workload) {
    if (queued.has(workload.id)) return;
    queued.add(workload.id);
    for (const edge of [...workload.dependencies, ...workload.references]) {
      const target = byId.get(edge.effectiveTarget ?? edge.target);
      if (target) add(target);
    }
    ordered.push(workload);
  }
  workloads.forEach(add);
  return { ordered, byId };
}

function command(raw, location) {
  if (raw == null) return undefined;
  if (!Array.isArray(raw) || raw.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
    unsupported('Use an explicit command and entrypoint argv list.', location);
  }
  return raw;
}

function valuesFor(plan, byId) {
  const generated = new Map();
  function value(data, location) {
    if (data.kind === 'literal') return data.value;
    if (data.kind === 'generated') {
      if (!generated.has(data.id)) generated.set(data.id, randomBytes(data.bytes).toString(data.encoding));
      return generated.get(data.id);
    }
    if (data.kind === 'template') {
      return data.parts.map((part) => typeof part === 'string' ? part : reference(part, location)).join('');
    }
    return reference(data, location);
  }
  function reference(data, location) {
    if (data.phase === 'input') {
      const input = plan.inputs[data.field];
      if (input.type !== 'file' && input.default !== undefined) return input.default;
    }
    if (data.phase === 'containerEndpoint') {
      const workload = byId.get(data.target);
      if (data.field === 'host') return workload.id;
      const [port] = data.field === 'origin'
        ? workload.ports.filter(({ protocol }) => protocol === 'tcp') : workload.ports;
      if (data.field === 'port') return port.target;
      if (data.field === 'origin') return `${port.appProtocol}://${workload.id}:${port.target}`;
    }
    unsupported('This value needs runtime allocation or an unavailable input.', location);
  }
  return value;
}

export async function launchContainers(plan, run, engine) {
  const { ordered, byId } = orderedWorkloads(plan);
  if (plan.instance.listeners.length) unsupported('Listeners require a gateway supervisor.', plan.instance.listeners[0].location);
  const value = valuesFor(plan, byId);
  const configs = ordered.map((workload) => {
    const keyOf = ({ target, protocol }) => `${target}/${protocol}`;
    const distinct = new Set(workload.ports.map(keyOf));
    if (workload.ports.some(({ target, protocol, bind, published }) => !Number.isInteger(target) ||
        !['tcp', 'udp'].includes(protocol) || bind !== '127.0.0.1' || published !== 'auto') ||
        distinct.size !== workload.ports.length) {
      unsupported('Use distinct fixed target ports with automatic 127.0.0.1 publications.', workload.location);
    }
    const environment = workload.environment.filter(({ action }) => action !== 'drop').map(({ key, value: data, location }) => {
      const setting = String(value(data, location));
      if (setting.includes('\0')) unsupported('Environment values must not contain a NUL byte.', location);
      return `${key}=${setting}`;
    });
    return {
      workload, environment,
      command: command(workload.argvData?.map((arg) => String(value(arg, workload.location))) ?? workload.argv, workload.location),
      entrypoint: command(workload.entrypoint, workload.location),
    };
  });
  const publications = [];
  if (configs.length === 0) return { publications };

  await run.pinEngine();
  const images = new Map();
  for (const { workload } of configs) {
    if (!images.has(workload.image)) images.set(workload.image, await engine.image(workload.image));
  }

  const network = await run.create('network', 'bridge');
  const named = new Map();
  for (const { workload, ...config } of configs) {
    const image = images.get(workload.image);
    const mounts = [];
    for (const { source, ...mount } of workload.storage) {
      if (!named.has(source)) named.set(source, await run.create('volume', source));
      mounts.push({ ...mount, id: named.get(source) });
    }
    for (const target of image.volumes) {
      // Cover image-declared volumes explicitly so Docker never allocates an unjournaled anonymous volume.
      if (!target.startsWith('/') || target === '/' || posix.normalize(target) !== target ||
          target.endsWith('/') || /[\x00-\x1f]/.test(target)) {
        unsupported('The image declares an unsupported volume target.', workload.location);
      }
      if (!mounts.some((mount) => mount.target === target)) {
        mounts.push({ id: await run.create('volume', workload.id + ':' + target), target });
      }
    }
    const id = await run.create('container', workload.id, {
      ...config, network, image: image.id, mounts, ports: workload.ports,
      aliases: [workload.id, ...(workload.networkAliases ?? [])],
    });
    const actual = await run.startContainer(id);
    if (actual.length !== workload.ports.length || workload.ports.some(({ target, protocol }) =>
      actual.filter((binding) => binding.host === '127.0.0.1' && binding.target === target &&
        binding.protocol === protocol && Number.isInteger(binding.port) &&
        binding.port > 0 && binding.port <= 65535).length !== 1)) {
      throw new RunError('ENGINE_PUBLICATION', 'Docker did not report exactly the requested loopback publications.');
    }
    publications.push(...actual.map((port) => ({ workload: workload.id, ...port })));
  }
  return { publications };
}
