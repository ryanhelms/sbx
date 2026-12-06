import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { problem } from './errors.js';
import { protocolVersion, readManifest, startCommand } from './manifest.js';
import { validInitialize, validResponse } from './protocol.js';
import { hashTree } from './tree.js';

export const pluginLimits = Object.freeze({
  messageBytes: 1024 * 1024, // one reply line
  outputBytes: 8 * 1024 * 1024, // everything a plug-in writes to stdout in one session
  stderrBytes: 64 * 1024, // what is kept of stderr; the rest is read and dropped
  startMs: 5_000, callMs: 10_000, shutdownMs: 1_000,
});

const decoder = new TextDecoder('utf-8', { fatal: true });
const line = (message) => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n';
const within = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
};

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
  const error = (code, message, details) => problem(code, `The plug-in "${name}" ${message}`, { plugin: name, ...details });

  // Not the repo and not the plug-in directory: the plug-in is handed data, never a place to look.
  const home = await mkdtemp(join(tmpdir(), 'sbx-plugin-'));
  const child = spawn(executable, args, {
    cwd: home, env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: home, LANG: 'C' },
    detached: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const tooLarge = () => error('PLUGIN_LIMIT', `sent a message larger than ${limits.messageBytes} bytes.`);
  const pending = new Map();
  const kept = [];
  let keptBytes = 0;
  let outputBytes = 0;
  let partial = [];
  let partialBytes = 0;
  let nextId = 1;
  let failure;
  let gone = false;
  let closing;
  const exited = Promise.withResolvers();
  const closed = new Promise((resolve) => child.once('close', resolve));

  // The child leads its own group, so this reaches anything it started as well.
  function killGroup() {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (cause) {
      // macOS answers EPERM when only a zombie is left in the group.
      if (cause.code !== 'ESRCH' && cause.code !== 'EPERM') throw cause;
    }
  }

  function end(reason) {
    if (failure) return;
    failure = reason;
    killGroup();
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(reason);
    }
    pending.clear();
  }

  function receive(bytes) {
    let message;
    try {
      message = JSON.parse(decoder.decode(bytes));
    } catch {
      return end(error('PLUGIN_PROTOCOL', 'sent a line that is not JSON.'));
    }
    if (!validResponse(message)) return end(error('PLUGIN_PROTOCOL', 'sent a message that is not a JSON-RPC 2.0 response.'));
    const call = pending.get(message.id);
    if (!call) return end(error('PLUGIN_PROTOCOL', 'answered a request the core did not make.'));
    pending.delete(message.id);
    clearTimeout(call.timer);
    if (!message.error) return call.resolve(message.result);
    // The message is the plug-in's own text. It is shown, cut short, and never acted on.
    const { code, message: text } = message.error;
    call.reject(error('PLUGIN_ERROR', `refused ${call.method}: ${text.slice(0, 200)}`, { rpcCode: code }));
  }

  child.stdout.on('data', (chunk) => {
    if (failure || closing) return;
    outputBytes += chunk.length;
    if (outputBytes > limits.outputBytes) return end(error('PLUGIN_LIMIT', `wrote more than ${limits.outputBytes} bytes.`));
    let start = 0;
    for (let stop = chunk.indexOf(10); stop !== -1 && !failure; stop = chunk.indexOf(10, start)) {
      const bytes = Buffer.concat([...partial, chunk.subarray(start, stop)]);
      partial = [];
      partialBytes = 0;
      start = stop + 1;
      if (bytes.length > limits.messageBytes) end(tooLarge());
      else receive(bytes);
    }
    if (failure || start === chunk.length) return;
    partial.push(chunk.subarray(start));
    partialBytes += chunk.length - start;
    if (partialBytes > limits.messageBytes) end(tooLarge());
  });
  child.stderr.on('data', (chunk) => {
    if (keptBytes < limits.stderrBytes) kept.push(chunk.subarray(0, limits.stderrBytes - keptBytes));
    keptBytes += chunk.length;
  });
  // A write to a plug-in that already left fails here. Its exit is reported instead.
  child.stdin.on('error', () => {});
  child.once('error', () => {
    gone = true;
    end(error('PLUGIN_START', 'could not be started.'));
    exited.resolve();
  });
  child.once('exit', (code, exitSignal) => {
    gone = true;
    killGroup();
    if (!closing) end(error('PLUGIN_EXITED', 'exited before the core closed it.', { exitCode: code, signal: exitSignal }));
    exited.resolve();
  });
  const abort = () => end(error('PLUGIN_ABORTED', 'was stopped because the operation was cancelled.'));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();

  function request(method, params, timeoutMs) {
    if (failure || closing) return Promise.reject(failure ?? error('PLUGIN_EXITED', 'was already closed.'));
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => end(error('PLUGIN_TIMEOUT', `did not answer ${method} within ${timeoutMs} ms.`)), timeoutMs);
      pending.set(id, { method, resolve, reject, timer });
      child.stdin.write(line({ id, method, params }));
    });
  }

  // Orderly first: a `shutdown` notification and the end of stdin. Then the group is killed
  // whether or not the plug-in left, and the private directory is removed.
  function close() {
    closing ??= (async () => {
      signal?.removeEventListener('abort', abort);
      if (!failure && !gone) {
        child.stdin.end(line({ method: 'shutdown' }));
        await within(exited.promise, limits.shutdownMs);
      }
      const clean = gone && !failure;
      if (!gone) killGroup();
      child.stdin.destroy();
      // A descendant that left the group can hold the pipes open. Do not wait for it.
      await within(closed, limits.shutdownMs);
      child.stdout.destroy();
      child.stderr.destroy();
      await rm(home, { recursive: true, force: true });
      return { clean };
    })();
    return closing;
  }

  const session = {
    manifest,
    methods: [],
    stderr: () => Buffer.concat(kept).toString('utf8'),
    close,
    // `validate` checks the result before the caller sees it. A method the plug-in did not offer
    // is not called, unless `probe` asks how the plug-in answers one.
    async call(method, params, { validate, timeoutMs = limits.callMs, probe = false } = {}) {
      if (typeof validate !== 'function') throw new TypeError('A plug-in call needs a reply schema.');
      if (!probe && !session.methods.includes(method)) throw error('PLUGIN_PROTOCOL', `does not offer ${method}.`);
      const result = await request(method, params, timeoutMs);
      if (!validate(result)) throw error('PLUGIN_RESPONSE', `sent a ${method} reply that does not match its schema.`);
      return result;
    },
  };
  try {
    const hello = await request('initialize', { protocolVersion, kind }, limits.startMs);
    if (!validInitialize(hello)) throw error('PLUGIN_RESPONSE', 'sent an initialize reply that does not match its schema.');
    if (hello.protocolVersion !== protocolVersion) {
      throw error('PLUGIN_VERSION', `speaks protocol ${hello.protocolVersion}. This sbx speaks protocol ${protocolVersion}.`);
    }
    if (hello.name !== name) throw error('PLUGIN_RESPONSE', `answered initialize as "${hello.name}".`);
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
