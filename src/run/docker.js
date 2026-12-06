import { Agent, request } from 'node:http';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute } from 'node:path';
import { DiscoveryError } from '../errors.js';
import { RunError } from './errors.js';

const api = '/v1.48';
const maxResponse = 2 * 1024 * 1024;
const fullId = /^[a-f0-9]{64}$/;
const volumeId = /^workbench-run-[a-f0-9-]{36}-[a-f0-9-]{36}$/;
const routes = { container: 'containers', volume: 'volumes', network: 'networks' };

function objectPath(kind, id) {
  if (!Object.hasOwn(routes, kind) || !(kind === 'volume' ? volumeId : fullId).test(id)) {
    throw new RunError('OWNERSHIP_MISMATCH', 'Docker requires an exact recorded object ID.');
  }
  return `/${routes[kind]}/${encodeURIComponent(id)}`;
}

const unavailable = () => new RunError('ENGINE_UNAVAILABLE', 'Could not communicate with the accepted local Docker socket.');
const unexpected = () => new RunError('ENGINE_RESPONSE', 'Docker returned an unexpected response.');

function demultiplex(data) {
  if (!data?.length) return '';
  if (data.length < 8 || ![1, 2].includes(data[0]) || data.readUIntBE(1, 3) !== 0) return data.toString('utf8');
  const chunks = [];
  for (let offset = 0; offset + 8 <= data.length;) {
    const end = offset + 8 + data.readUInt32BE(offset + 4);
    chunks.push(data.subarray(offset + 8, end));
    offset = end;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function execOutput(bytes) {
  const streams = { 1: [], 2: [] };
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 8 > bytes.length || bytes.readUIntBE(offset + 1, 3) !== 0 ||
        ![1, 2, 3].includes(bytes[offset])) throw unexpected();
    const end = offset + 8 + bytes.readUInt32BE(offset + 4);
    if (end > bytes.length) throw unexpected();
    streams[bytes[offset] === 1 ? 1 : 2].push(bytes.subarray(offset + 8, end));
    offset = end;
  }
  return { stdout: Buffer.concat(streams[1]).toString('utf8'), stderr: Buffer.concat(streams[2]).toString('utf8') };
}

export function dockerBackend(socketPath = '/var/run/docker.sock') {
  if (!isAbsolute(socketPath) || socketPath.includes('\0')) {
    throw new DiscoveryError('ENGINE_SOCKET', 'Use an absolute path to an explicitly accepted local Docker Unix socket.');
  }
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  let opened = false;
  let identity;
  // Once identified, this command cannot reconnect to a replacement daemon.
  agent.createConnection = (_options, callback) => {
    if (opened) return callback(unavailable());
    opened = true;
    return createConnection({ path: socketPath });
  };

  async function apiRequest(method, path, data, statuses, timeout = 10_000, binary = false) {
    const body = data === undefined ? undefined : JSON.stringify(data);
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath, path: api + path, method, agent, signal: AbortSignal.timeout(timeout),
        headers: body === undefined ? {} : {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        },
      }, (response) => {
        const chunks = [];
        let size = 0;
        response.on('error', () => reject(unavailable()));
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxResponse) req.destroy(unexpected());
          else chunks.push(chunk);
        });
        response.on('end', () => {
          if (!statuses.includes(response.statusCode)) {
            // A client error is an answer: the request created nothing. Anything else leaves that open.
            const refused = response.statusCode >= 400 && response.statusCode < 500;
            reject(new RunError('ENGINE_OPERATION', 'Docker refused the requested operation.', { refused }));
            return;
          }
          try {
            const bytes = size && response.statusCode < 400 ? Buffer.concat(chunks) : null;
            const value = bytes && (binary ? bytes : JSON.parse(bytes));
            resolve({ status: response.statusCode, value });
          } catch {
            reject(unexpected());
          }
        });
      });
      req.on('error', (error) => reject(error instanceof RunError ? error : unavailable()));
      req.end(body);
    });
  }

  function attachExec(path, signal) {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ Detach: false, Tty: false });
      let stream;
      const abort = () => stream?.destroy(unavailable());
      const req = request({
        socketPath, path: api + path, method: 'POST', agent: false, signal,
        headers: { Connection: 'Upgrade', Upgrade: 'tcp',
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      });
      req.on('upgrade', (response, socket, head) => {
        stream = socket;
        const chunks = [];
        let size = 0;
        socket.once('error', (error) => reject(error instanceof RunError ? error : unavailable()));
        socket.once('close', () => {
          signal.removeEventListener('abort', abort);
          reject(unavailable());
        });
        if (response.statusCode !== 101) return socket.destroy(unexpected());
        function receive(chunk) {
          size += chunk.length;
          if (size > maxResponse) socket.destroy(unexpected());
          else chunks.push(chunk);
        }
        receive(head);
        socket.on('data', receive);
        socket.once('end', () => {
          try { resolve(execOutput(Buffer.concat(chunks))); }
          catch (error) { reject(error); }
          socket.destroy();
        });
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      req.once('response', (response) => {
        response.destroy();
        reject(new RunError(response.statusCode === 500 ? 'ENGINE_EXEC_START' : 'ENGINE_OPERATION',
          'Docker refused to attach to the recorded exec.'));
      });
      req.once('error', () => reject(unavailable()));
      req.end(body);
    });
  }

  async function inspect(kind, id) {
    const path = objectPath(kind, id);
    if (kind === 'container') {
      // An exact-ID summary exposes labels, state and ports without opening the container's config or filesystem.
      const filter = encodeURIComponent(JSON.stringify({ id: [id] }));
      const { value } = await apiRequest('GET', `/containers/json?all=1&filters=${filter}`, undefined, [200]);
      if (!Array.isArray(value)) throw unexpected();
      const item = value.find(({ Id }) => Id === id);
      if (item) return {
        id: item.Id, labels: item.Labels, running: item.State === 'running',
        active: ['running', 'paused', 'restarting'].includes(item.State),
        ports: item.Ports,
      };
      return null;
    }
    const { value } = await apiRequest('GET', path, undefined, [200, 404]);
    if (!value) return null;
    if (kind === 'network') return { id: value.Id, labels: value.Labels };
    return { id: value.Name, labels: value.Labels, stamp: value.CreatedAt };
  }

  async function confirm(kind, id, expected) {
    const actual = await inspect(kind, id);
    if (actual === null) return null;
    if (actual.id !== expected.id || actual.stamp !== expected.stamp ||
        !Object.entries(expected.labels).every(([key, value]) => actual.labels?.[key] === value)) {
      throw new RunError('OWNERSHIP_MISMATCH', 'Docker ownership changed before mutation.');
    }
    return actual;
  }

  return {
    close: () => agent.destroy(),
    async identify() {
      if (identity !== undefined) return identity;
      const { value } = await apiRequest('GET', '/info', undefined, [200]);
      if (value?.OSType !== 'linux' || Number(value.ServerVersion?.split('.')[0]) < 28 ||
          !/^\d+\./.test(value.ServerVersion ?? '') ||
          (process.platform === 'darwin' ? value.OperatingSystem !== 'Docker Desktop' : process.platform !== 'linux') ||
          typeof value.ID !== 'string' || !value.ID) {
        throw new RunError('ENGINE_UNSUPPORTED', 'Use Docker Engine 28+ on Linux or Docker Desktop with Engine 28+ on macOS.');
      }
      identity = 'docker:' + value.ID;
      return identity;
    },
    async image(reference) {
      const { value } = await apiRequest('GET', `/images/${encodeURIComponent(reference)}/json`, undefined, [200, 404]);
      if (!value) throw new RunError('IMAGE_NOT_LOCAL', 'The exact approved image reference must already be available locally.');
      if (!/^sha256:[a-f0-9]{64}$/.test(value.Id) || value.Os !== 'linux') throw unexpected();
      return { id: value.Id, volumes: Object.keys(value.Config?.Volumes ?? {}) };
    },
    async create(kind, { name, labels, options }) {
      if (!volumeId.test(name)) throw unexpected();
      if (kind === 'network') {
        const { value } = await apiRequest('POST', '/networks/create', {
          Name: name, Driver: 'bridge', EnableIPv6: false, Labels: labels,
          Options: {
            'com.docker.network.bridge.host_binding_ipv4': '127.0.0.1',
            'com.docker.network.bridge.gateway_mode_ipv4': 'nat',
          },
        }, [201]);
        if (!fullId.test(value?.Id)) throw unexpected();
        return { id: value.Id };
      }
      if (kind === 'volume') {
        const { value } = await apiRequest('POST', '/volumes/create', { Name: name, Driver: 'local', Labels: labels }, [201]);
        // A local volume's opaque key is returned as Name. Docker may return an existing volume
        // on collision, so retain its creation identity and independently verify all marks.
        if (value?.Name !== name || value.Driver !== 'local' || !value.CreatedAt) throw unexpected();
        return { id: value.Name, stamp: value.CreatedAt };
      }
      if (kind !== 'container') throw unexpected();
      const { image, command, entrypoint, environment, network, mounts, ports, aliases, healthcheck } = options;
      const bindings = Object.fromEntries(ports.map(({ target, protocol }) => [
        `${target}/${protocol}`, [{ HostIp: '127.0.0.1', HostPort: '' }],
      ]));
      const { value } = await apiRequest('POST', `/containers/create?name=${encodeURIComponent(name)}`, {
        Image: image, Labels: labels, Cmd: command, Entrypoint: entrypoint, Env: environment,
        Healthcheck: healthcheck ?? { Test: ['NONE'] },
        ExposedPorts: Object.fromEntries(Object.keys(bindings).map((key) => [key, {}])),
        HostConfig: {
          NetworkMode: network, PortBindings: bindings,
          Mounts: mounts.map(({ id, target, readOnly, noCopy }) => ({
            Type: 'volume', Source: id, Target: target, ReadOnly: readOnly ?? false,
            VolumeOptions: { NoCopy: noCopy ?? false },
          })),
        },
        NetworkingConfig: { EndpointsConfig: { [network]: { NetworkID: network, Aliases: aliases } } },
      }, [201]);
      if (!fullId.test(value?.Id)) throw unexpected();
      return { id: value.Id };
    },
    inspect,
    // Docker filters by label. Each result is checked again here, mark by mark, before it is returned.
    async find(kind, labels) {
      const marks = Object.entries(labels ?? {});
      if (!Object.hasOwn(routes, kind) || !marks.length) throw unexpected();
      const filters = encodeURIComponent(JSON.stringify({ label: marks.map(([key, value]) => `${key}=${value}`) }));
      const list = kind === 'container' ? '/containers/json?all=1&' : `/${routes[kind]}?`;
      const { value } = await apiRequest('GET', `${list}filters=${filters}`, undefined, [200]);
      const items = kind === 'volume' ? value?.Volumes ?? [] : value;
      if (!Array.isArray(items)) throw unexpected();
      return items.filter((item) => marks.every(([key, mark]) => item?.Labels?.[key] === mark)).map((item) => {
        const found = kind === 'volume'
          ? { id: item.Name, stamp: item.CreatedAt, labels: item.Labels } : { id: item.Id, labels: item.Labels };
        if (!(kind === 'volume' ? volumeId : fullId).test(found.id)) throw unexpected();
        return found;
      });
    },
    async exec(id, expected, argv, { timeoutMs = 10_000, signal } = {}) {
      const attempt = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
      const container = await confirm('container', id, expected);
      if (!container?.running) throw new RunError('OWNERSHIP_MISMATCH', 'The recorded container is no longer running.');
      attempt.throwIfAborted();
      const { value: created } = await apiRequest('POST', objectPath('container', id) + '/exec', {
        Cmd: argv, AttachStdout: true, AttachStderr: true, AttachStdin: false, Tty: false,
        // Clear loader settings before the exec process (including env itself) starts.
        Env: ['LD_PRELOAD=', 'LD_LIBRARY_PATH=', 'LD_AUDIT=', 'GLIBC_TUNABLES=', 'LC_ALL=C'],
      }, [201]);
      attempt.throwIfAborted();
      if (!fullId.test(created?.Id)) throw unexpected();
      const path = '/exec/' + created.Id;
      // Docker upgrades this stream on a separate connection. Its only target is
      // the exec ID returned by the pinned daemon for the verified container.
      const output = await attachExec(path + '/start', attempt);
      while (!attempt.aborted) {
        const { value } = await apiRequest('GET', path + '/json', undefined, [200]);
        if (value?.ID !== created.Id || value.ContainerID !== id || typeof value.Running !== 'boolean') throw unexpected();
        if (!value.Running) {
          if (!Number.isInteger(value.ExitCode)) throw unexpected();
          return { ...output, code: value.ExitCode };
        }
        await delay(20, undefined, { signal: attempt });
      }
      attempt.throwIfAborted();
    },
    async logs(id, expected) {
      if (!(await confirm('container', id, expected))) return '';
      const { value } = await apiRequest('GET', objectPath('container', id) +
        '/logs?stdout=1&stderr=1&timestamps=1&tail=60', undefined, [200, 404], 1_000, true);
      return demultiplex(value);
    },
    async state(id, expected) {
      if (!(await confirm('container', id, expected))) return null;
      const { value } = await apiRequest('GET', objectPath('container', id) + '/json', undefined, [200, 404]);
      if (!value) return null;
      if (value.Id !== id || !value.State ||
          !Object.entries(expected.labels).every(([key, label]) => value.Config?.Labels?.[key] === label)) {
        throw new RunError('OWNERSHIP_MISMATCH', 'Docker ownership changed before reading workload state.');
      }
      const { Running: running, ExitCode: exitCode, Health: health } = value.State;
      return { running, exitCode, health: health?.Status };
    },
    async start(id, expected) {
      if (!(await confirm('container', id, expected))) throw new RunError('OWNERSHIP_MISMATCH', 'The recorded container disappeared.');
      await apiRequest('POST', objectPath('container', id) + '/start', undefined, [204, 304]);
      const actual = await confirm('container', id, expected);
      if (!actual || !Array.isArray(actual.ports)) throw unexpected();
      return actual.ports.filter(({ PublicPort }) => PublicPort !== undefined).map((port) => ({
        target: port.PrivatePort, protocol: port.Type, host: port.IP, port: port.PublicPort,
      }));
    },
    async remove(kind, id, expected) {
      const path = objectPath(kind, id);
      const actual = await confirm(kind, id, expected);
      if (!actual) return;
      if (kind === 'container' && actual.active) {
        await apiRequest('POST', path + '/stop?t=3', undefined, [204, 304, 404]);
        if (!(await confirm(kind, id, expected))) return;
      }
      await apiRequest('DELETE', path, undefined, [204, 404]);
    },
  };
}
