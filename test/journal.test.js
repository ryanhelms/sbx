import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RunError } from '../src/run/errors.js';
import { enrollTrust, reviewTrust } from '../src/trust/index.js';

const launcher = fileURLToPath(new URL('../bin/sbx.js', import.meta.url));
const compose = 'services:\n  lantern:\n    image: busybox:1.37\n';
const now = Date.UTC(2026, 0, 1);

class FakeEngine {
  identity = 'engine-one';
  objects = new Map();
  mutations = [];
  calls = [];
  offline = false;
  lostReply = false;
  beforeCreate = async () => {};

  async identify() {
    this.calls.push('identify');
    if (this.offline) throw Object.assign(new Error('Unavailable'), { code: 'ENGINE_UNAVAILABLE' });
    return this.identity;
  }

  async create(kind, { labels }) {
    await this.beforeCreate();
    const id = randomBytes(32).toString('hex');
    this.objects.set(id, { kind, id, labels, name: 'identical-display-name' });
    this.mutations.push(['create', id]);
    if (this.lostReply) throw new Error('Lost create reply');
    return { id };
  }

  async inspect(kind, id) {
    this.calls.push(['inspect', id]);
    const item = this.objects.get(id);
    return item?.kind === kind ? item : null;
  }

  async remove(kind, id, expected) {
    const live = this.objects.get(id);
    assert.equal(live.kind, kind);
    assert.deepEqual(live.labels, expected.labels);
    this.mutations.push(['remove', id]);
    this.objects.delete(id);
  }
}

async function fixture(t, document = compose, enroll = true) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-journal-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const grantStore = join(base, 'grants');
  await Promise.all([tree, store, grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'compose.yaml'), document);
  const authority = { launcher, grantStore };
  if (enroll) {
    const { reviewId } = await reviewTrust({ tree }, authority);
    await enrollTrust({ tree }, authority, reviewId);
  }
  const engine = new FakeEngine();
  return { base, tree, store, authority, engine, clock: () => now };
}

async function begin(f, effect = ({ run }) => run.create('network', 'bridge')) {
  const { superviseRun } = await import('../src/run/supervisor.js');
  return superviseRun({ tree: f.tree }, f.authority, f, effect);
}

async function down(f, id) {
  const { downRun } = await import('../src/run/supervisor.js');
  return downRun({ ...f, id });
}

async function gc(f, apply = false) {
  const { collectRuns } = await import('../src/run/supervisor.js');
  return collectRuns({ ...f, apply });
}

async function saved(f, id) {
  return JSON.parse(await readFile(join(f.store, id + '.json'), 'utf8'));
}

const removals = (engine) => engine.mutations.filter(([action]) => action === 'remove').map(([, id]) => id);

test('approval precedes store and engine effects, and supplies the checked snapshot', async (t) => {
  const f = await fixture(t);
  const manifest = join(f.tree, 'compose.yaml');
  await writeFile(manifest, compose.replace('busybox:1.37', 'docker.io/library/busybox:1.37'));
  await assert.rejects(begin(f), { code: 'TRUST_IMAGE' });
  assert.deepEqual(f.engine.calls, []);
  assert.deepEqual(await readdir(f.store), []);
  await writeFile(manifest, compose);
  await begin(f, ({ plan, executables }) => {
    assert.equal(plan.workloads[0].image, 'busybox:1.37');
    assert.deepEqual(executables, []);
  });
});

test('two stores with identical engine display names remove only their own exact IDs', async (t) => {
  const one = await fixture(t);
  const two = await fixture(t);
  two.engine = one.engine;
  const first = await begin(one, async ({ run }) => {
    await run.create('network', 'bridge');
    await run.create('volume', 'scratch');
    await run.create('container', 'lamp');
  });
  const second = await begin(two);
  const ids = first.record.resources.map(({ id }) => id);
  assert.notEqual(first.record.storeId, second.record.storeId);
  assert.notEqual(first.record.generation, first.record.id);
  assert.equal(one.engine.objects.get(ids[0]).name, one.engine.objects.get(second.record.resources[0].id).name);
  assert.equal((await stat(join(one.store, first.record.id + '.json'))).mode & 0o777, 0o600);

  await writeFile(join(one.tree, 'sandbox.yaml'), ': invalid\n  - [');
  await rm(one.authority.grantStore, { recursive: true });
  assert.equal((await down(one, first.record.id)).record.status, 'stopped');
  assert.deepEqual(removals(one.engine), ids.toReversed());
  assert.deepEqual([...one.engine.objects.keys()], [second.record.resources[0].id]);
  assert.equal((await saved(one, first.record.id)).status, 'stopped');
  await down(one, first.record.id);
  assert.deepEqual(removals(one.engine), ids.toReversed());
  await down(two, second.record.id);
});

test('stale lifetime and changed engine preserve records with zero foreign mutations', async (t) => {
  const f = await fixture(t);
  const { record } = await begin(f);
  const [{ id }] = record.resources;
  f.engine.identity = 'replacement-engine';
  const before = f.engine.calls.length;
  const wrongEngine = await down(f, record.id);
  assert.deepEqual(wrongEngine.issues.map(({ code }) => code), ['ENGINE_CHANGED']);
  assert.deepEqual(f.engine.calls.slice(before), ['identify']);
  f.engine.identity = record.engine;
  f.engine.objects.get(id).labels['io.sandbox.generation'] = 'stale-generation';
  const wrongGeneration = await down(f, record.id);
  assert.deepEqual(wrongGeneration.issues.map(({ code }) => code), ['OWNERSHIP_MISMATCH']);
  assert.deepEqual(removals(f.engine), []);
  assert.equal((await saved(f, record.id)).resources[0].id, id);
});

test('create intent reaches disk first; a lost reply stays ambiguous and known IDs roll back', async (t) => {
  const f = await fixture(t);
  let runId;
  await assert.rejects(begin(f, async ({ run }) => {
    runId = run.id;
    const network = await run.create('network', 'bridge');
    assert.equal((await saved(f, runId)).resources[0].id, network);
    f.engine.beforeCreate = async () => {
      const { resources } = await saved(f, runId);
      assert.equal(resources[1].kind, 'container');
      assert.equal(resources[1].id, undefined);
      assert.equal(resources[1].state, 'intent');
    };
    f.engine.lostReply = true;
    await run.create('container', 'lamp');
  }), (error) => Boolean(runId) && error.runId === runId);
  const [known, ambiguous] = f.engine.mutations.filter(([action]) => action === 'create').map(([, id]) => id);
  assert.deepEqual(removals(f.engine), [known]);
  assert.deepEqual([...f.engine.objects.keys()], [ambiguous]);
  const prior = f.engine.calls.length;
  const result = await down(f, runId);
  assert.deepEqual(result.issues.map(({ code }) => code), ['CREATION_UNCERTAIN']);
  assert.ok(!f.engine.calls.slice(prior).some((call) => call?.[1] === ambiguous));
  assert.equal((await saved(f, runId)).resources[1].state, 'intent');
});

test('GC resumes an abrupt supervisor exit using only the exact IDs that reached disk', async (t) => {
  const f = await fixture(t);
  const script = join(f.base, 'crash.mjs');
  const proof = join(f.base, 'engine-objects.json');
  const options = JSON.stringify({
    tree: f.tree, authority: f.authority, store: f.store, proof, identity: f.engine.identity,
  });
  await writeFile(script, `
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { superviseRun } from ${JSON.stringify(new URL('../src/run/supervisor.js', import.meta.url).href)};
const { tree, authority, store, proof, identity } = ${options};
const objects = [];
const engine = {
  async identify() { return identity; },
  async inspect(_kind, id) { return objects.find((object) => object.id === id); },
  async create(kind, { labels }) {
    const id = randomBytes(32).toString('hex');
    objects.push({ id, kind, labels });
    await writeFile(proof, JSON.stringify(objects));
    if (kind === 'container') process.exit(43);
    return { id };
  },
};
await superviseRun({ tree }, authority, { store, engine }, async ({ run }) => {
  await run.create('network', 'bridge');
  await run.create('container', 'lamp');
});
`);
  const crash = spawnSync(process.execPath, [script], { cwd: f.base, env: {}, encoding: 'utf8', timeout: 8000 });
  assert.ifError(crash.error);
  assert.equal(crash.status, 43, crash.stderr);
  const [known, uncertain] = JSON.parse(await readFile(proof, 'utf8'));
  f.engine.objects = new Map([[known.id, known], [uncertain.id, uncertain]]);
  const { candidates } = await gc(f);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].reason, 'interrupted');
  const [{ record, issues }] = (await gc(f, true)).results;
  assert.equal(record.id, candidates[0].id);
  assert.equal(record.status, 'stopping');
  assert.deepEqual(issues.map(({ code }) => code), ['CREATION_UNCERTAIN']);
  assert.deepEqual(removals(f.engine), [known.id]);
  assert.deepEqual([...f.engine.objects.keys()], [uncertain.id]);
});

test('a reused PID is never signalled, and a matching start identity gets the verified handle', async (t) => {
  const f = await fixture(t);
  const stopped = [];
  const live = new Map([[111, 'replacement'], [222, 'same-process']]);
  f.processes = {
    async inspect(pid) {
      if (!live.has(pid)) return null;
      return { pid, start: live.get(pid), handle: { pid, start: live.get(pid) } };
    },
    async stop(handle) { stopped.push(handle); },
  };
  const { record } = await begin(f, async ({ run }) => {
    await run.recordProcess({ pid: 111, start: 'old-process' });
    await run.recordProcess({ pid: 222, start: 'same-process' });
  });
  const result = await down(f, record.id);
  assert.deepEqual(stopped, [{ pid: 222, start: 'same-process' }]);
  assert.deepEqual(result.issues.map(({ code }) => code), ['PROCESS_IDENTITY_CHANGED']);
  assert.equal((await saved(f, record.id)).processes[0].pid, 111);
});

test('GC previews expiry without writes, retries after outage, and skips an unexpired run', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.tree, 'sandbox.yaml'), 'apiVersion: sandbox/v1alpha1\ninstance: {ttlSeconds: 5}\n');
  const { reviewId } = await reviewTrust({ tree: f.tree }, f.authority);
  await enrollTrust({ tree: f.tree }, f.authority, reviewId);
  const expired = (await begin(f)).record;
  const fresh = (await begin({ ...f, clock: () => now + 10_000 })).record;
  f.clock = () => now + 6000;
  const file = join(f.store, expired.id + '.json');
  const previous = await readFile(file, 'utf8');
  const preview = await gc(f);
  assert.deepEqual(preview.candidates, [{ id: expired.id, reason: 'expired' }]);
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.deepEqual(removals(f.engine), []);

  f.engine.offline = true;
  const first = await gc(f, true);
  assert.equal(first.results[0].issues[0].code, 'ENGINE_UNAVAILABLE');
  assert.deepEqual(removals(f.engine), []);
  assert.equal((await saved(f, expired.id)).status, 'stopping');

  f.engine.offline = false;
  assert.equal((await gc(f, true)).results[0].record.status, 'stopped');
  assert.deepEqual(removals(f.engine), [expired.resources[0].id]);
  assert.deepEqual([...f.engine.objects.keys()], [fresh.resources[0].id]);
  assert.deepEqual((await gc(f, true)).candidates, []);
  await down(f, fresh.id);
});

test('a per-run lock excludes cleanup during creation without locking a different run', async (t) => {
  const f = await fixture(t);
  const other = (await begin(f)).record;
  let release;
  let allocated;
  const entered = new Promise((resolve) => { allocated = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const creating = begin(f, async ({ run }) => {
    allocated(run.id);
    await blocked;
  });
  const id = await entered;
  try {
    await assert.rejects(down(f, id), { code: 'RUN_BUSY' });
    assert.equal((await down(f, other.id)).record.status, 'stopped');
  } finally {
    release();
    await creating;
  }
  assert.equal((await down(f, id)).record.status, 'stopped');
});

test('CLI GC preview works on a private store without a manifest or an engine', async (t) => {
  const f = await fixture(t, '', false);
  const result = spawnSync(process.execPath, [
    launcher, 'gc', '--tree', f.tree, '--run-store', f.store, '--json',
  ], { cwd: f.base, env: {}, encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { version: 1, apply: false, candidates: [], results: [] });
});

test('a refused create leaves nothing pending, so the run can be fully cleaned up', async (t) => {
  const f = await fixture(t);
  const create = f.engine.create.bind(f.engine);
  f.engine.create = async (kind, options) => {
    if (kind === 'volume') throw Object.assign(new RunError('ENGINE_OPERATION', 'Refused'), { refused: true });
    return create(kind, options);
  };
  const failure = await begin(f, async ({ run }) => {
    await run.create('network', 'bridge');
    await run.create('volume', 'paper');
  }).then(() => assert.fail('The refused create must fail startup.'), (error) => error);

  assert.deepEqual(failure.issues, []);
  const record = await saved(f, failure.runId);
  assert.equal(record.status, 'failed');
  assert.deepEqual(record.resources.map(({ kind, state }) => [kind, state]), [['network', 'removed']]);
  assert.equal(f.engine.objects.size, 0);

  const result = await down(f, failure.runId);
  assert.equal(result.record.status, 'stopped');
  assert.deepEqual(result.issues, []);
  assert.deepEqual((await gc(f)).candidates, []);
});

test('the Docker backend marks a client refusal, and no other failure, as creating nothing', async (t) => {
  const { dockerBackend } = await import('../src/run/docker.js');
  const base = await mkdtemp(join(tmpdir(), 'wb-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const socket = join(base, 's');
  let status;
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end('{"message":"no"}');
  });
  await new Promise((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const name = 'workbench-run-00000000-0000-0000-0000-000000000000-00000000-0000-0000-0000-000000000000';

  for (const [code, refused] of [[400, true], [409, true], [500, false]]) {
    status = code;
    const engine = dockerBackend(socket);
    await assert.rejects(engine.create('volume', { name, labels: {} }),
      (error) => error.code === 'ENGINE_OPERATION' && error.refused === refused);
    engine.close();
  }
});
