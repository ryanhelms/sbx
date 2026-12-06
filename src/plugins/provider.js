import { createRegistry } from '../providers/registry.js';
import { fail } from './errors.js';
import { startPlugin } from './host.js';
import { ports } from './protocol.js';
import { listPlugins } from './store.js';

// Under a grant, only the reviewed version of a plug-in starts. This runs before the host
// re-hashes the directory, so approved hash, install record and files on disk all agree.
function requirePin({ name, version, sha256 }, pins) {
  if (pins && !pins.some((pin) => pin.name === name && pin.version === version && pin.sha256 === sha256)) {
    fail('TRUST_PLUGIN', `The plug-in "${name}" is outside the approved grant. Review the plan again.`, { plugin: name });
  }
}

/**
 * A provider backed by an installed plug-in. This is the one adapter between a port and the host,
 * for every plug-in kind. `open` starts the plug-in and returns a session with one function per
 * method of its port. Each function sends its params and returns a reply already checked against
 * the method's schema. The caller keeps every decision about what to do with that data.
 */
export function pluginProvider(plugin, { pins, limits, signal } = {}) {
  const { name, kind, version, sha256 } = plugin;
  const { methods } = ports[kind];
  return {
    type: name, kind, plugin: { name, kind, version, sha256 },
    async open() {
      requirePin(plugin, pins);
      const session = await startPlugin(plugin, { limits, signal });
      const missing = Object.keys(methods).filter((method) => !session.methods.includes(method));
      if (missing.length) {
        await session.close();
        fail('PLUGIN_PROTOCOL', `The plug-in "${name}" does not offer ${missing.join(', ')}.`, { plugin: name });
      }
      const calls = Object.entries(methods).map(([method, table]) => [method, (params) => session.call(method, params, table)]);
      const { manifest, stderr, close, call } = session;
      return { manifest, stderr, close, call, ...Object.fromEntries(calls) };
    },
  };
}

/** Every installed plug-in of one kind, registered by name as a provider type of that port. */
export async function pluginRegistry(store, kind, options) {
  const registry = createRegistry(`${ports[kind].port} plug-in`, ['open']);
  for (const plugin of await listPlugins(store)) {
    if (plugin.kind === kind) registry.register(pluginProvider(plugin, options));
  }
  return registry;
}
