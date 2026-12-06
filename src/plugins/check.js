import { isDeepStrictEqual } from 'node:util';
import { DiscoveryError } from '../errors.js';
import { pluginProvider } from './provider.js';
import { installedPlugin, storeVersion } from './store.js';

/**
 * The seam for port conformance suites. A suite is `async (session, plugin) => checks`, where each
 * check is `{ id, status: 'passed' | 'failed', code?, message? }`. Register one per plug-in kind,
 * for example `conformanceSuites.set('reader', readerSuite)`. `plugin test` runs it after the
 * generic checks below. No suite is registered yet, so the report says `unavailable`.
 */
export const conformanceSuites = new Map();

// What the host can ask of any plug-in of a kind without knowing a repo.
const selfChecks = {
  reader: [
    // The same bytes must give the same rows. A reader may also refuse empty files, both times.
    ['read-repeatable', async (session) => {
      const files = Object.fromEntries(session.manifest.reads.map((name) => [name, '']));
      const answers = [];
      for (let turn = 0; turn < 2; turn += 1) {
        answers.push(await session.read({ files }).catch((error) => {
          if (error.code !== 'PLUGIN_ERROR') throw error;
          return { refused: error.rpcCode };
        }));
      }
      if (!isDeepStrictEqual(...answers)) {
        throw new DiscoveryError('PLUGIN_RESPONSE', 'Two reads of the same files gave different replies.');
      }
    }],
  ],
};

const generic = [
  ['unknown-method', async (session) => {
    const answer = await session.call('sbx/unknown', {}, { validate: () => true, probe: true }).then(() => null, (error) => error);
    if (answer?.code !== 'PLUGIN_ERROR') {
      throw answer ?? new DiscoveryError('PLUGIN_PROTOCOL', 'An unknown method must be answered with an error.');
    }
  }],
];

/** Starts an installed plug-in and runs the checks that need no repo. Used by `plugin test`. */
export async function testPlugin(storePath, name, options) {
  const plugin = await installedPlugin(storePath, name);
  const { kind, version, sha256 } = plugin;
  const checks = [];
  const record = async (id, effect) => {
    try {
      await effect();
      checks.push({ id, status: 'passed' });
      return true;
    } catch (error) {
      if (!(error instanceof DiscoveryError)) throw error;
      checks.push({ id, status: 'failed', code: error.code, message: error.message });
      return false;
    }
  };
  let session;
  // Covers the directory hash, the start, the protocol version and the methods of the port.
  if (await record('initialize', async () => { session = await pluginProvider(plugin, options).open(); })) {
    let suite = [];
    try {
      for (const [id, check] of [...generic, ...selfChecks[kind] ?? []]) await record(id, () => check(session));
      if (conformanceSuites.has(kind)) suite = await conformanceSuites.get(kind)(session, plugin);
    } finally {
      // A plug-in that failed a check above may already have been killed, so only a healthy one is judged here.
      const healthy = checks.every(({ status }) => status === 'passed');
      const { clean } = await session.close();
      if (healthy) {
        await record('shutdown', () => {
          if (!clean) throw new DiscoveryError('PLUGIN_TIMEOUT', 'The plug-in did not exit after shutdown and was killed.');
        });
      }
    }
    checks.push(...suite);
  }
  return {
    version: storeVersion, name, kind, pluginVersion: version, sha256, checks,
    conformance: conformanceSuites.has(kind) ? 'ran' : 'unavailable',
  };
}
