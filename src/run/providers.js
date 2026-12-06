import { createRegistry } from '../providers/registry.js';
import { dockerBackend } from './docker.js';
import { processAdapter } from './processes.js';

// Extension point 3: a runtime provider creates, starts, watches and removes one kind of workload.
// The supervisor receives an opened provider and never names an engine. Every provider keeps the
// same rules: exact IDs with ownership marks, loopback-only publishing, a pinned engine identity,
// and cleanup that works from the journal alone.
export const runtimeCapabilities = Object.freeze([
  'processes', 'containers', 'networks', 'volumes', 'images', 'publish', 'exec', 'state', 'logs',
]);

export const runtimeProviders = createRegistry('runtime', ['open']);

runtimeProviders.register({
  type: 'docker', workloads: 'container',
  capabilities: ['containers', 'networks', 'volumes', 'images', 'publish', 'exec', 'state', 'logs'],
  open: ({ socket }) => dockerBackend(socket),
});

runtimeProviders.register({
  type: 'native', workloads: 'native', capabilities: ['processes'],
  open: () => processAdapter(),
});

// Older or test engines may not list capabilities. Then a method's presence stands for it.
const methodFor = { exec: 'exec', state: 'state', logs: 'logs', images: 'image' };

export function supports(engine, capability) {
  if (!engine) return false;
  if (typeof engine.capabilities === 'function') return engine.capabilities().includes(capability);
  const method = methodFor[capability];
  return method ? typeof engine[method] === 'function' : true;
}

// What a compiled plan asks of its container engine, with the first workload that needs each item.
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
