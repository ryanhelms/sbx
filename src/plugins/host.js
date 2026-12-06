import { problem } from './errors.js';
import { startLines } from './lines.js';
import { protocolVersion, readManifest, startCommand } from './manifest.js';
import { validInitialize, validResponse } from './protocol.js';
import { hashTree } from './tree.js';

export const pluginLimits = Object.freeze({
  messageBytes: 1024 * 1024, // one reply line
  outputBytes: 8 * 1024 * 1024, // everything a plug-in writes to stdout in one session
  stderrBytes: 64 * 1024, // what is kept of stderr; the rest is read and dropped
  startMs: 5_000, callMs: 10_000, shutdownMs: 1_000,
});

// Re-hashes the installed directory against its pin, then reads the manifest from the bytes it
// just checked. This runs before every start, so a changed file never executes.
async function verify(plugin) {
  const { name, kind, version, sha256, directory } = plugin;
  const tree = await hashTree(directory);
  if (tree.sha256 !== sha256) {
    throw problem('PLUGIN_CHANGED', `The files of the plug-in "${name}" differ from the installed version. Add it again.`,
      { plugin: name });
  }
  const manifest = await readManifest(directory);
  if (manifest.name !== name || manifest.kind !== kind || manifest.version !== version) {
    throw problem('PLUGIN_CHANGED', `The manifest of the plug-in "${name}" differs from its install record.`, { plugin: name });
  }
  return { manifest, argv: startCommand(directory, manifest, tree.files.map((file) => file.name)) };
}

/**
 * Starts an installed plug-in and completes the `initialize` handshake.
 *
 * The child gets a fixed environment, an empty private working directory and its own process
 * group. It is sent requests as lines of JSON-RPC 2.0 on stdin and answers on stdout. Its stderr
 * is kept in a bounded buffer and never parsed. A timeout, an abort, a line that is not a valid
 * response or too much output ends the session and kills the whole group.
 *
 * @param {{name: string, kind: string, version: string, sha256: string, directory: string}} plugin
 * @param {{limits?: object, signal?: AbortSignal}} [options]
 * @returns the session: `manifest`, `methods`, `call(method, params, { validate, timeoutMs })`,
 *   `stderr()` and `close()`. Always call `close`.
 */
export async function startPlugin(plugin, { limits: overrides, signal } = {}) {
  const limits = { ...pluginLimits, ...overrides };
  const { name, kind } = plugin;
  signal?.throwIfAborted();
  const { manifest, argv: [executable, ...args] } = await verify(plugin);
  const error = (code, message, details) =>
    problem('PLUGIN_' + code, `The plug-in "${name}" ${message}`, { plugin: name, ...details });

  const pending = new Map();
  let nextId = 1;

  function receive(message) {
    if (!validResponse(message)) return lines.end(error('PROTOCOL', 'sent a message that is not a JSON-RPC 2.0 response.'));
    const call = pending.get(message.id);
    if (!call) return lines.end(error('PROTOCOL', 'answered a request the core did not make.'));
    pending.delete(message.id);
    clearTimeout(call.timer);
    if (!message.error) return call.resolve(message.result);
    // The message is the plug-in's own text. It is shown, cut short, and never acted on.
    const { code, message: text } = message.error;
    call.reject(error('ERROR', `refused ${call.method}: ${text.slice(0, 200)}`, { rpcCode: code }));
  }
  function ended(reason) {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(reason);
    }
    pending.clear();
  }

  const lines = await startLines(executable, args, { prefix: 'sbx-plugin-', limits, error, receive, ended });
  const abort = () => lines.end(error('ABORTED', 'was stopped because the operation was cancelled.'));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();

  function request(method, params, timeoutMs) {
    if (!lines.open()) return Promise.reject(lines.failure() ?? error('EXITED', 'was already closed.'));
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => lines.end(error('TIMEOUT', `did not answer ${method} within ${timeoutMs} ms.`)), timeoutMs);
      pending.set(id, { method, resolve, reject, timer });
      lines.send({ id, method, params });
    });
  }

  // Orderly first: a `shutdown` notification and the end of stdin. Then the group is killed
  // whether or not the plug-in left, and the private directory is removed.
  function close() {
    signal?.removeEventListener('abort', abort);
    return lines.close({ method: 'shutdown' });
  }

  const session = {
    manifest,
    methods: [],
    stderr: lines.stderr,
    close,
    // `validate` checks the result before the caller sees it. A method the plug-in did not offer
    // is not called, unless `probe` asks how the plug-in answers one.
    async call(method, params, { validate, timeoutMs = limits.callMs, probe = false } = {}) {
      if (typeof validate !== 'function') throw new TypeError('A plug-in call needs a reply schema.');
      if (!probe && !session.methods.includes(method)) throw error('PROTOCOL', `does not offer ${method}.`);
      const result = await request(method, params, timeoutMs);
      if (!validate(result)) throw error('RESPONSE', `sent a ${method} reply that does not match its schema.`);
      return result;
    },
  };
  try {
    const hello = await request('initialize', { protocolVersion, kind }, limits.startMs);
    if (!validInitialize(hello)) throw error('RESPONSE', 'sent an initialize reply that does not match its schema.');
    if (hello.protocolVersion !== protocolVersion) {
      throw error('VERSION', `speaks protocol ${hello.protocolVersion}. This sbx speaks protocol ${protocolVersion}.`);
    }
    if (hello.name !== name) throw error('RESPONSE', `answered initialize as "${hello.name}".`);
    session.methods = hello.methods;
    return session;
  } catch (cause) {
    await close();
    throw cause;
  }
}

export async function withPlugin(plugin, options, effect) {
  const session = await startPlugin(plugin, options);
  try {
    return await effect(session);
  } finally {
    await session.close();
  }
}
