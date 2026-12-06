import { createRegistry } from '../providers/registry.js';
import { dockerBackend } from './docker.js';
import { processAdapter } from './processes.js';

/**
 * The runtime port. A runtime provider creates, starts, watches and removes one kind of workload.
 * The supervisor receives an opened provider and never names an engine.
 *
 * Rules every provider keeps:
 * - Return exact IDs and ownership marks. Never act on a name alone.
 * - Publish endpoints on 127.0.0.1 only.
 * - Pin the engine identity, and refuse a different engine during a run.
 * - Refuse privileged mode, host networking and host mounts.
 * - After a crash, `inspect` and `remove` work from the journal alone.
 * - `exec`, `logs`, `state`, `start` and `remove` confirm `expected` against the live object
 *   themselves. The core may call them outside the journal's queue, so the caller's earlier
 *   ownership check is not enough.
 *
 * @typedef {object} Expected What the journal recorded for one object.
 * @property {string} id Exact engine ID.
 * @property {string} [stamp] Creation stamp, where the engine has one.
 * @property {Record<string, string>} labels Ownership marks.
 *
 * @typedef {object} ContainerRuntime Opened by a provider whose `workloads` is 'container'.
 * @property {string} type
 * @property {() => string[]} capabilities Items from `runtimeCapabilities`.
 * @property {() => Promise<string>} identify Engine identity as `<type>:<id>`, pinned in the journal.
 * @property {(reference: string) => Promise<{id: string, volumes: string[]}>} image
 * @property {(kind: string, request: {name: string, labels: object, options: object}) => Promise<{id: string, stamp?: string}>} create
 * @property {(kind: string, id: string) => Promise<object | null>} inspect `null` when absent.
 * @property {(id: string, expected: Expected) => Promise<object[]>} start Returns loopback publications.
 * @property {(id: string, expected: Expected) => Promise<{running: boolean, exitCode: number, health?: string}>} state
 * @property {(id: string, expected: Expected, argv: string[], options?: object) => Promise<{stdout: string, stderr: string, code: number}>} exec
 * @property {(id: string, expected: Expected) => Promise<string>} logs
 * @property {(kind: string, id: string, expected: Expected) => Promise<void>} remove
 * @property {() => void} close
 *
 * @typedef {object} ProcessRuntime Opened by a provider whose `workloads` is 'native'.
 * @property {string} type
 * @property {() => string[]} capabilities
 * @property {Function} start
 * @property {Function} inspect
 * @property {Function} stop
 * @property {Function} forget
 *
 * @typedef {object} RuntimeProvider
 * @property {string} type
 * @property {'container' | 'native'} workloads
 * @property {string[]} capabilities What an opened runtime of this type can do.
 * @property {object} [settings] JSON Schema for the options of an instance of this type. No options when absent.
 * @property {string[]} [locations] Options that say where the engine is. Only machine or private settings set them.
 * @property {(settings?: object) => ContainerRuntime | ProcessRuntime} open
 */

export const runtimeCapabilities = Object.freeze([
  'processes', 'containers', 'networks', 'volumes', 'images', 'publish', 'exec', 'state', 'logs',
]);

/** Methods an opened runtime must have, by the kind of workload it runs. */
export const runtimeMethods = Object.freeze({
  container: Object.freeze(['identify', 'create', 'inspect', 'remove']),
  native: Object.freeze(['start', 'inspect', 'stop', 'forget']),
});

export const runtimeProviders = createRegistry('runtime', ['open']);

const dockerCapabilities = ['containers', 'networks', 'volumes', 'images', 'publish', 'exec', 'state', 'logs'];

runtimeProviders.register({
  type: 'docker', workloads: 'container', capabilities: dockerCapabilities,
  settings: {
    type: 'object', additionalProperties: false,
    properties: { socket: { type: 'string', pattern: '^/[^\\u0000]*$' } },
  },
  locations: ['socket'],
  open: ({ socket } = {}) => ({ type: 'docker', capabilities: () => [...dockerCapabilities], ...dockerBackend(socket) }),
});

runtimeProviders.register({
  type: 'native', workloads: 'native', capabilities: ['processes'],
  open: () => ({ type: 'native', capabilities: () => ['processes'], ...processAdapter() }),
});

// Test engines may not list capabilities. Then a method's presence stands for it.
const methodFor = { exec: 'exec', state: 'state', logs: 'logs', images: 'image' };

export function supports(engine, capability) {
  if (!engine) return false;
  if (typeof engine.capabilities === 'function') return engine.capabilities().includes(capability);
  const method = methodFor[capability];
  return method ? typeof engine[method] === 'function' : true;
}

/** What a compiled plan asks of its container engine, with the first workload that needs each item. */
export function requiredCapabilities(plan) {
  const needs = new Map();
  const need = (capability, workload) => { if (!needs.has(capability)) needs.set(capability, workload); };
  const containers = plan.capabilities?.containers ?? [];
  for (const { id, ports, storage } of containers) {
    need('containers', id);
    need('networks', id);
    need('images', id);
    if (ports?.length) need('publish', id);
    if (storage?.length) need('volumes', id);
  }
  for (const { id, probe } of plan.capabilities?.probes ?? []) {
    if (containers.some((container) => container.id === id) && !probe?.disabled) need('state', id);
  }
  for (const job of plan.capabilities?.jobs ?? []) if (job.seed) need('exec', job.id);
  return [...needs].map(([capability, workload]) => ({ capability, workload }));
}

export function missingCapabilities(plan, engine) {
  return requiredCapabilities(plan).filter(({ capability }) => !supports(engine, capability));
}
