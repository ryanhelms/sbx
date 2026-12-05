import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { createServer, request } from 'node:http';
import { request as secureRequest } from 'node:https';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { DiscoveryError } from '../errors.js';
import { readText } from '../files.js';
import { RunError } from './errors.js';
import { errorHeader, generationHeader, loopback, openLoopback, requestOptions, runHeader } from './gateway.js';
import { ownershipCode } from './ownership.js';
import { openRunStore, runVersion, scopedTree, selectRun } from './store.js';
import { references } from './values.js';

const validPort = (value) => Number.isInteger(value) && value > 0 && value <= 65535;
const isDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sign = (key, data) => createHmac('sha256', Buffer.from(key, 'hex')).update(data).digest('hex');
const signed = (key, data, signature) => isDigest(signature) &&
  timingSafeEqual(Buffer.from(sign(key, data), 'hex'), Buffer.from(signature, 'hex'));
const controlPath = (work) => join(work, 'check-control.json');
const requestWindow = 15_000;
const batchTimeout = 60_000;
const maxBody = 1024 * 1024;

const controlFailure = (code) => new RunError(code, {
  CHECK_UNAVAILABLE: 'The selected run has no available check supervisor.',
  CHECK_BUSY: 'The selected run is already running its checks.',
  CHECK_IDENTITY: 'The check response did not identify the selected run.',
  CHECK_APPROVAL: 'The run plan or grant changed. Start an approved run to execute checks.',
}[code]);

export async function openCheckControl(run, signal, execute) {
  const key = randomBytes(32).toString('hex');
  const used = new Map();
  let active;
  const server = createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }, (req, res) => {
    req.on('error', () => res.destroy());
    const nonce = req.headers['x-sbx-check-nonce'];
    const proof = req.headers['x-sbx-check-proof'];
    const now = Date.now();
    if (signal.aborted || req.method !== 'POST' || req.url !== '/check' || req.headers.host !== loopback + ':' + bound.port ||
        req.headers.origin || req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0 ||
        typeof nonce !== 'string' || !/^\d{13}\.[a-f0-9-]{36}$/.test(nonce) ||
        Math.abs(now - Number(nonce.slice(0, 13))) > requestWindow ||
        !signed(key, 'request\n' + nonce, proof)) {
      res.writeHead(404, { connection: 'close' }).end();
      return;
    }
    for (const [past, expires] of used) if (expires < now) used.delete(past);
    const send = (status, result) => {
      if (res.destroyed) return;
      const body = JSON.stringify(result);
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close',
        'x-sbx-check-proof': sign(key, 'response\n' + nonce + '\n' + status + '\n' + body) }).end(body);
    };
    if (active || used.has(nonce) || used.size >= 256) {
      send(409, { code: 'CHECK_BUSY' });
      return;
    }
    used.set(nonce, Number(nonce.slice(0, 13)) + requestWindow);
    req.socket.setTimeout(0);
    const disconnect = new AbortController();
    res.once('close', () => disconnect.abort());
    const deadline = AbortSignal.any([signal, disconnect.signal, AbortSignal.timeout(batchTimeout)]);
    active = execute(deadline).then(
      (checks) => send(200, { version: runVersion, id: run.id, generation: run.generation, checks }),
      (error) => send(error.code === 'CHECK_APPROVAL' ? 403 : 503,
        { code: error.code === 'CHECK_APPROVAL' ? error.code : 'CHECK_UNAVAILABLE' }),
    ).finally(() => { active = undefined; });
  });
  server.setTimeout(5_000, (socket) => socket.destroy());
  const bound = await openLoopback(server);
  try {
    await writeFile(controlPath(run.workPath), JSON.stringify({ key, port: bound.port, generation: run.generation }),
      { mode: 0o600, flag: 'wx' });
  } catch (error) {
    await bound.close();
    throw error;
  }
  return async () => {
    await bound.close();
    await active;
  };
}

async function readBody(response, limit = maxBody) {
  let size = 0;
  const chunks = [];
  for await (const chunk of response) {
    size += chunk.length;
    if (size > limit) throw new RunError('CHECK_BODY_LIMIT', 'The response exceeds the check body limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function receive(send, options, consume) {
  return new Promise((resolve, reject) => {
    const req = send(options, (res) => {
      res.on('error', reject);
      Promise.resolve().then(() => consume(res)).then(resolve, reject).finally(() => res.destroy());
    });
    req.on('error', reject);
    req.end();
  });
}

export async function checkRun({ store: path, tree: input, id: requested }) {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const run = await selectRun(store, tree, requested);
  const { id } = run;
  if (!run.managed || !['ready', 'degraded', 'unknown'].includes(run.status)) throw controlFailure('CHECK_UNAVAILABLE');
  let info;
  try {
    info = JSON.parse(await readText(controlPath(store.workPath(id)), 1024));
  } catch {
    throw controlFailure('CHECK_UNAVAILABLE');
  }
  if (!isDigest(info?.key) || !validPort(info.port) || info.generation !== run.generation) throw controlFailure('CHECK_IDENTITY');
  const nonce = Date.now() + '.' + randomUUID();
  try {
    return await receive(request, {
      hostname: loopback, port: info.port, path: '/check', method: 'POST', agent: false,
      headers: { 'x-sbx-check-nonce': nonce, 'x-sbx-check-proof': sign(info.key, 'request\n' + nonce) },
      signal: AbortSignal.timeout(batchTimeout + 5_000),
    }, async (res) => {
      const body = await readBody(res, 64 * 1024);
      if (!signed(info.key, 'response\n' + nonce + '\n' + res.statusCode + '\n' + body, res.headers['x-sbx-check-proof'])) {
        throw controlFailure('CHECK_IDENTITY');
      }
      const result = JSON.parse(body);
      if (res.statusCode === 409) throw controlFailure('CHECK_BUSY');
      if (res.statusCode === 403) {
        const error = controlFailure('CHECK_APPROVAL');
        throw new DiscoveryError(error.code, error.message);
      }
      if (res.statusCode !== 200) throw controlFailure('CHECK_UNAVAILABLE');
      if (result.version !== runVersion || result.id !== id || result.generation !== run.generation) {
        throw controlFailure('CHECK_IDENTITY');
      }
      return result;
    });
  } catch (error) {
    throw error instanceof RunError || error instanceof DiscoveryError ? error : controlFailure('CHECK_UNAVAILABLE');
  }
}

export async function httpAssertion(check, values, getTarget, signal, run) {
  const managed = references(check.url)[0];
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers();
  const subscription = addAbortListener(signal, () => cancelled.reject(signal.reason));
  let target;
  try {
    target = await Promise.race([getTarget(managed), cancelled.promise]);
  } finally {
    subscription[Symbol.dispose]();
  }
  if (!target?.origin) return { code: 'CHECK_UNAVAILABLE' };
  const address = values.value(check.url, check, check.location);
  const suffix = address.slice(target.origin.length);
  if (!address.startsWith(target.origin) || suffix && !/^\/(?![\\/])/.test(suffix) || /[#\\\x00-\x20\x7f]/.test(suffix)) {
    return { code: 'CHECK_IDENTITY' };
  }
  const url = new URL(target.origin);
  if (target.current && !target.current()) return { code: target.failure?.() ?? 'CHECK_IDENTITY' };
  const send = url.protocol === 'https:' ? secureRequest : request;
  return receive(send, {
    ...requestOptions(url, target), path: suffix || '/', headers: { host: url.host },
    method: check.method ?? 'GET', signal,
  }, async (res) => {
    const identified = managed.phase === 'listener'
      ? res.headers[runHeader] === run.id && res.headers[generationHeader] === run.generation
      : target.current();
    if (!identified) return { code: target.failure?.() ?? 'CHECK_IDENTITY' };
    if (managed.phase === 'listener' && res.statusCode === 503 && res.headers[errorHeader] === ownershipCode) {
      return { code: ownershipCode };
    }
    const actualStatus = res.statusCode;
    const expectedStatus = check.status ?? 200;
    if (actualStatus !== expectedStatus) return { code: 'CHECK_STATUS', actualStatus, expectedStatus };
    if (check.bodyIncludes !== undefined && !(await readBody(res)).includes(check.bodyIncludes)) {
      return { code: 'CHECK_BODY', actualStatus, expectedStatus };
    }
    if (target.current && !target.current()) return { code: target.failure?.() ?? 'CHECK_IDENTITY' };
    return { actualStatus, expectedStatus };
  });
}
