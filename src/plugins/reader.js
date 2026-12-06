import { resolve } from 'node:path';
import { DiscoveryError } from '../errors.js';
import { confinedPath, isWithin, readText } from '../files.js';
import { fail } from './errors.js';
import { pluginRegistry } from './provider.js';
import { openPluginStore } from './store.js';

const maxFileBytes = 512 * 1024;

// The core opens each file the manifest asks for: a literal path inside the tree, no links out of
// it, and a size limit. A file that is absent is left out.
async function gather(root, reads) {
  const files = {};
  for (const name of reads) {
    const location = { file: name, line: 1, column: 1 };
    let path;
    try {
      path = await confinedPath(root, resolve(root, name), 'file', location);
    } catch (error) {
      if (error instanceof DiscoveryError && error.code === 'PATH_NOT_FOUND') continue;
      throw error;
    }
    files[name] = await readText(path, maxFileBytes, location);
  }
  return files;
}

// Turns the reply into the inventory rows every reader returns. The schema already bounded the
// reply. These checks need the request: a row must point into a file the plug-in was sent.
function rows(reply, files, name) {
  const ids = new Set();
  return reply.workloads.map(({ id, argv, image, location: { file, line, column = 1 } }) => {
    if (ids.has(id) || !Object.hasOwn(files, file)) {
      fail('PLUGIN_RESPONSE', `The plug-in "${name}" sent a duplicate workload or a location outside the files it was sent.`,
        { plugin: name });
    }
    ids.add(id);
    return {
      id, role: 'long-running', location: { file, line, column }, profile: { anyOf: [] }, ports: [], dependencies: [],
      storage: [], environment: [], environmentFiles: [],
      ...(image !== undefined && { image }), ...(argv && { command: argv }),
    };
  });
}

/**
 * The source reader port, filled by an installed reader plug-in. The overlay names the reader. The
 * machine's store supplies it. `plugins.pins` holds the versions a grant approved, when one applies.
 */
export async function pluginSourceReader(root, { reader: name, location }, { store: storePath, roots = [root], ...options } = {}) {
  const store = await openPluginStore(storePath);
  // A checkout cannot bring its own store, or it would install plug-ins by being cloned.
  if (store && roots.some((checkout) => isWithin(checkout, store))) {
    fail('PLUGIN_STORE', 'Keep the plug-in store outside the checkout.', { location });
  }
  const readers = await pluginRegistry(store ?? storePath, 'reader', options);
  if (!readers.has(name)) {
    // A repo can ask for a plug-in by name. Only the machine can install one.
    fail('PLUGIN_NOT_INSTALLED', `No reader plug-in named "${name}" is installed on this machine. Review it, then run plugin add.`,
      { location });
  }
  const provider = readers.get(name);
  return {
    type: name,
    async read() {
      const session = await provider.open();
      try {
        const { reads } = session.manifest;
        const files = await gather(root, reads);
        if (!Object.keys(files).length) {
          fail('SOURCE_NOT_FOUND', `The tree holds none of the files the reader "${name}" reads: ${reads.join(', ')}.`,
            { location });
        }
        const reply = await session.read({ files });
        const { version, sha256 } = provider.plugin;
        return {
          source: { kind: 'plugin', reader: name, version, sha256, reads, files: Object.keys(files) },
          workloads: rows(reply, files, name), storage: [],
        };
      } finally {
        await session.close();
      }
    },
  };
}
