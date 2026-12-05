import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { enrollTrust, reviewTrust } from '../src/trust/index.js';

const launcher = fileURLToPath(new URL('../bin/sbx.js', import.meta.url));
const reference = (key) => '$' + '{' + key + '}';
const manifest = (data) => ({ apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' }, ...data });
const native = (script, extra) => ({ run: 'native', workload: {}, argv: [process.execPath, script], ...extra });
const web = (extra) => native('serve.cjs', {
  endpoint: { port: 'auto' },
  argv: [process.execPath, 'serve.cjs', reference('services.lamp.hostPort')],
  probe: { kind: 'http', url: reference('services.lamp.origin') + '/ready', timeoutMs: 2_500 },
  ...extra,
});
const server = `
const http = require('node:http');
const fs = require('node:fs');
const value = fs.existsSync('output') ? fs.readFileSync('output', 'utf8') : 'alive';
http.createServer((request, response) => {
  response.setHeader('x-sbx-workload-token', process.env.SBX_WORKLOAD_TOKEN);
  response.end(value);
}).listen(Number(process.argv[2]), '127.0.0.1', () => {
  console.log('serving ' + value);
});
`;

async function fixture(t, data, files = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-execution-')));
  const sessions = [];
  t.after(async () => {
    for (const { child, closed } of sessions) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    }
    await rm(base, { recursive: true, force: true });
  });
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const authority = { launcher, grantStore: join(base, 'grants'), executableDirs: [dirname(process.execPath)] };
  await Promise.all([tree, store, authority.grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(manifest(data)));
  for (const [name, value] of Object.entries(files)) {
    await mkdir(dirname(join(tree, name)), { recursive: true });
    await writeFile(join(tree, name), value);
  }
  const { reviewId } = await reviewTrust({ tree }, authority);
  await enrollTrust({ tree }, authority, reviewId);
  return { tree, store, authority, sessions };
}

function command(f, action, ...args) {
  const child = spawn(process.execPath, [launcher, action, ...args, '--tree', f.tree, '--run-store', f.store,
    ...(action === 'up' ? ['--grant-store', f.authority.grantStore] : []), '--json'], {
    env: { TMPDIR: dirname(f.tree) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
  const output = () => { try { return JSON.parse(stdout); } catch {} };
  const deadline = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  }, 25_000).unref();
  const closed = once(child, 'close').then(([code]) => {
    clearTimeout(deadline);
    return { code, stdout, stderr, result: output() };
  });
  f.sessions.push({ child, closed });
  return { child, closed, output };
}

async function until(read, limit = 15_000) {
  const end = Date.now() + limit;
  do {
    const result = await read();
    if (result) return result;
    await delay(45);
  } while (Date.now() < end);
  assert.fail('Expected runtime state was not reached');
}

async function up(f) {
  const started = command(f, 'up');
  const result = await Promise.race([
    until(started.output),
    started.closed.then(({ code, stderr }) => assert.fail(`up exited ${code}: ${stderr}`)),
  ]);
  assert.equal(result.status, 'ready');
  return { ...started, result };
}

async function childFailure(f, code, step) {
  const result = await command(f, 'up').closed;
  assert.equal(result.code, 1, result.stderr);
  const error = JSON.parse(result.stderr.trim().split('\n').at(-1)).error;
  assert.equal(error.code, code, result.stderr);
  assert.equal(error.step, step);
  assert.equal(typeof error.log, 'string');
  const record = JSON.parse(await readFile(join(f.store, error.runId + '.json'), 'utf8'));
  assert.equal(record.status, 'failed');
  assert.ok(record.processes.length);
  assert.ok(record.processes.every(({ state }) => state === 'removed'));
  return error;
}

async function list(f) {
  const { code, result, stderr } = await command(f, 'ls').closed;
  assert.equal(code, 0, stderr);
  return result.runs.at(0);
}

async function contents(endpoint) {
  const response = await fetch(endpoint.origin, { signal: AbortSignal.timeout(1_500) });
  return response.text();
}

test('jobs respect stages, successful dependencies, a skipped conditional and independent warnings', async (t) => {
  const f = await fixture(t, {
    inputs: { optional: { type: 'boolean', default: false } },
    jobs: {
      after: { argv: [process.execPath, 'job.cjs', 'after'], stage: 'afterReady', needs: ['first'] },
      warning: { argv: [process.execPath, 'job.cjs', 'warning'], stage: 'beforeReady', onFailure: 'warn' },
      first: { argv: [process.execPath, 'job.cjs', 'first'], stage: 'beforeReady', needs: ['skipped'] },
      skipped: { argv: [process.execPath, 'job.cjs', 'skipped'], stage: 'beforeReady', enabledBy: 'optional' },
    },
    services: { lamp: web({ needs: ['first'] }) },
  }, {
    'serve.cjs': server.replace("console.log('serving ' + value);", "fs.appendFileSync('order', 'service\\n');"),
    'job.cjs': `const fs = require('node:fs');
      fs.appendFileSync('order', process.argv[2] + '\\n');
      if (process.argv[2] === 'warning') process.exit(5);`,
  });
  const live = await up(f);
  const order = (await readFile(join(f.tree, 'order'), 'utf8')).trim().split('\n');
  assert.deepEqual(order.filter((phase) => phase !== 'warning'), ['first', 'service', 'after']);
  const status = await list(f);
  assert.equal(status.jobs.skipped.status, 'skipped');
  assert.equal(status.jobs.warning.status, 'warned');
  assert.equal(status.jobs.warning.exitCode, 5);
  const down = await command(f, 'down', live.result.id).closed;
  assert.equal(down.code, 0, down.stderr);
  assert.deepEqual(down.result.issues, []);
  assert.equal((await live.closed).code, 0);
});

test('reports job exit, denies its dependent, and succeeds after correcting the job', async (t) => {
  const f = await fixture(t, {
    jobs: {
      compile: { argv: [process.execPath, 'job.cjs'], stage: 'beforeReady', onFailure: 'warn' },
      prepare: { argv: [process.execPath, 'prepare.cjs'], stage: 'beforeReady', needs: ['compile'] },
    },
    services: { lamp: web({ needs: ['prepare'] }) },
  }, { 'job.cjs': "console.error('synthetic job failure'); process.exit(7);", 'prepare.cjs': '', 'serve.cjs': server });
  const error = await childFailure(f, 'DEPENDENCY_FAILED', 'prepare');
  const logs = await command(f, 'logs', error.runId).closed;
  assert.equal(logs.code, 0, logs.stderr);
  assert.match(logs.result.text, /synthetic job failure/);
  assert.equal((await list(f)).jobs.compile.exitCode, 7);
  await writeFile(join(f.tree, 'job.cjs'), '');
  const live = await up(f);
  assert.equal(await contents(live.result.endpoints[0]), 'alive');
  t.diagnostic(`job exit 7, up exit 1, failed run ${error.runId} drained, rerun ${live.result.id} ready`);
});

test('reports native startup exit and never treats a wrong-run endpoint as ready', async (t) => {
  const f = await fixture(t, { services: { lamp: web() } }, { 'serve.cjs': 'process.exit(13);' });
  const early = await childFailure(f, 'WORKLOAD_EXITED', 'lamp');
  assert.equal(early.exitCode, 13);
  await writeFile(join(f.tree, 'serve.cjs'), server.replace('process.env.SBX_WORKLOAD_TOKEN', "'foreign-run'"));
  await childFailure(f, 'PROBE_IDENTITY', 'lamp');
});

test('preflight rejects an unsupported native binding before allocating a run', async (t) => {
  const f = await fixture(t, { services: { lamp: web({ endpoint: { bind: '::1', port: 'auto' } }) } });
  const result = await command(f, 'up').closed;
  assert.equal(result.code, 2, result.stderr);
  assert.equal(JSON.parse(result.stderr).error.code, 'RUN_UNSUPPORTED');
  assert.deepEqual(await readdir(f.store), []);
});

test('a started dependency can launch its consumer before the provider is healthy', async (t) => {
  const f = await fixture(t, {
    services: {
      lamp: web(),
      helper: native('helper.cjs', { needs: ['lamp'] }),
    },
  }, {
    'serve.cjs': server.replace('response.end(value);',
      "response.statusCode = fs.existsSync('helper-started') ? 200 : 503; response.end(value);"),
    'helper.cjs': "require('node:fs').writeFileSync('helper-started', 'yes'); setInterval(() => {}, 1000);",
  });
  assert.equal((await up(f)).result.status, 'ready');
});

test('probes a native TCP identity and retries a reported collision with a fresh port', async (t) => {
  const f = await fixture(t, { services: { lamp: web({ probe: { kind: 'tcp', timeoutMs: 2_500 } }) } }, {
    'serve.cjs': `
      const fs = require('node:fs');
      const port = Number(process.env.SBX_PORT);
      if (!fs.existsSync('first-port')) {
        fs.writeFileSync('first-port', String(port));
        process.exit(98);
      }
      const greeting = process.env.SBX_WORKLOAD_TOKEN + '\\n';
      require('node:net').createServer((socket) => socket.end(greeting)).listen(port, '127.0.0.1');
    `,
  });
  const result = await up(f);
  const first = Number(await readFile(join(f.tree, 'first-port'), 'utf8'));
  assert.notEqual(result.result.endpoints[0].port, first);
});

test('reports stale evidence as unknown and an absent owned resource as degraded', async (t) => {
  const f = await fixture(t, { services: { lamp: { run: 'container', workload: { image: 'busybox:1.37' } } } });
  const { runWorkloads, listRuns } = await import('../src/run/runtime.js');
  const objects = new Map();
  let resource;
  const engine = {
    identify: async () => 'fictional-engine',
    image: async () => ({ id: 'fictional-image', volumes: [] }),
    async create(kind, { labels }) {
      const id = kind + '-identity';
      const item = { id, labels, running: kind === 'container' };
      objects.set(id, item);
      if (kind === 'container') resource = id;
      return { id };
    },
    inspect: async (_kind, id) => objects.get(id) ?? null,
    start: async () => [],
    async remove(_kind, id) { objects.delete(id); },
  };
  const stop = new AbortController();
  const running = runWorkloads({ tree: f.tree }, f.authority, { ...f, engine, signal: stop.signal, pollMs: 50 });
  try {
    await until(async () => (await listRuns(f)).runs[0]?.status === 'ready');
    const stale = (await listRuns({ ...f, clock: () => Date.now() + 60_000 })).runs[0];
    assert.equal(stale.status, 'unknown');
    assert.equal(stale.reason, 'EVIDENCE_STALE');
    objects.delete(resource);
    const degraded = await until(async () => {
      const status = (await listRuns(f)).runs[0];
      return status?.status === 'degraded' && status;
    });
    assert.equal(degraded.evidence.reason, 'RESOURCE_MISSING');
  } finally {
    stop.abort();
    await running;
  }
  assert.equal(objects.size, 0);
});

test('queues mid-build edits, keeps the last good output on failure, and reloads one of two runs', async (t) => {
  const data = {
    jobs: { build: {
      argv: [process.execPath, 'build.cjs'], stage: 'build', inputs: ['input'], outputs: ['output'], consumers: ['lamp'],
    } },
    services: { lamp: web() },
  };
  const build = `const fs = require('node:fs');
    const value = fs.readFileSync('input', 'utf8');
    fs.writeFileSync('building', value);
    setTimeout(() => {
      const output = value === 'other' ? require('node:path').join(process.env.SBX_BUILD_STAGE, 'output') : 'output';
      fs.writeFileSync(output, value);
      if (value === 'broken') process.exit(4);
    }, value === 'middle' ? 450 : 30);`;
  const a = await fixture(t, data, { input: 'first', 'serve.cjs': server, 'build.cjs': build });
  const b = await fixture(t, data, { input: 'other', 'serve.cjs': server, 'build.cjs': build });
  const [one, two] = await Promise.all([up(a), up(b)]);
  assert.equal(await contents(one.result.endpoints[0]), 'first');
  assert.equal(await contents(two.result.endpoints[0]), 'other');
  await writeFile(join(a.tree, 'input'), 'middle');
  await until(async () => (await readFile(join(a.tree, 'building'), 'utf8')) === 'middle');
  await writeFile(join(a.tree, 'input'), 'latest');
  const changed = await until(async () => {
    const state = await list(a);
    return state.status === 'ready' && state.buildGeneration > one.result.buildGeneration && state;
  });
  assert.equal(await contents(changed.endpoints[0]), 'latest');
  assert.notEqual(changed.workloads.lamp.generation, one.result.workloads.lamp.generation);
  await writeFile(join(a.tree, 'input'), 'broken');
  const failed = await until(async () => {
    const state = await list(a);
    return state.status === 'degraded' && state.evidence.reason === 'BUILD_FAILED' && state;
  });
  assert.equal(failed.jobs.build.exitCode, 4);
  assert.equal(failed.buildGeneration, changed.buildGeneration);
  assert.equal(await readFile(join(a.tree, 'output'), 'utf8'), 'latest');
  assert.equal(await contents(failed.endpoints[0]), 'latest');
  await writeFile(join(a.tree, 'input'), 'fixed');
  const recovered = await until(async () => {
    const state = await list(a);
    return state.status === 'ready' && state.buildGeneration > changed.buildGeneration && state;
  });
  assert.equal(await contents(recovered.endpoints[0]), 'fixed');
  assert.equal(await contents(two.result.endpoints[0]), 'other');
  assert.equal((await list(b)).workloads.lamp.generation, two.result.workloads.lamp.generation);
  t.diagnostic(`first run build generations ${one.result.buildGeneration} → ${changed.buildGeneration} → ${failed.buildGeneration} on failure → ${recovered.buildGeneration} on recovery`);
});

test('a live TTL stops the owned process and its loopback endpoint', async (t) => {
  const f = await fixture(t, { instance: { ttlSeconds: 4 }, services: { lamp: web() } }, { 'serve.cjs': server });
  const live = await up(f);
  const result = await live.closed;
  assert.equal(result.code, 0, result.stderr);
  assert.equal((await list(f)).status, 'stopped');
  await assert.rejects(contents(live.result.endpoints[0]));
  const record = JSON.parse(await readFile(join(f.store, live.result.id + '.json'), 'utf8'));
  assert.ok(record.processes.every(({ state }) => state === 'removed'));
});

test('GC verifies a native drain after abrupt supervisor exit, including a descendant listener', async (t) => {
  const launchDescendant = `
    require('node:child_process').spawn(process.execPath, ['descendant.cjs'], { stdio: 'ignore' });
  `;
  const f = await fixture(t, { services: { lamp: web() } }, {
    'serve.cjs': launchDescendant + server,
    'descendant.cjs': `
      const http = require('node:http');
      const listener = http.createServer((request, response) => response.end('descendant'));
      listener.listen(0, '127.0.0.1', () => {
        require('node:fs').writeFileSync('descendant-port', String(listener.address().port));
      });
    `,
  });
  const live = await up(f);
  const port = await until(() => readFile(join(f.tree, 'descendant-port'), 'utf8').catch(() => null));
  assert.equal(await contents({ origin: 'http://127.0.0.1:' + port }), 'descendant');
  live.child.kill('SIGKILL');
  await live.closed;
  const preview = await until(async () => {
    const { result } = await command(f, 'gc').closed;
    return result?.candidates.some(({ id, reason }) => id === live.result.id && reason === 'dead');
  });
  assert.ok(preview);
  const gc = await command(f, 'gc', '--apply').closed;
  assert.equal(gc.code, 0, gc.stderr);
  assert.equal(gc.result.results[0].record.status, 'stopped');
  assert.ok(gc.result.results[0].record.processes.every(({ state }) => state === 'removed'));
  await assert.rejects(contents({ origin: 'http://127.0.0.1:' + port }));
  await assert.rejects(contents(live.result.endpoints[0]));
});

test('refuses a build output that would replace sources, before any build runs', async (t) => {
  for (const [name, job, service] of [
    ['an input', { inputs: ['src/main.txt'], outputs: ['src'] }, {}],
    ['a watch path', { inputs: ['input'], outputs: ['src'] }, { watch: ['src/main.txt'] }],
    ['the build directory', { inputs: ['input'], outputs: ['src'], cwd: 'src' }, {}],
    ['the overlay', { inputs: ['input'], outputs: ['sandbox.yaml'] }, {}],
  ]) {
    await t.test(name, async (t) => {
      const f = await fixture(t, {
        services: { app: native('idle.cjs', service) },
        jobs: { make: { argv: [process.execPath, 'build.cjs'], stage: 'build', consumers: ['app'], ...job } },
      }, {
        input: 'first',
        'idle.cjs': 'setInterval(() => {}, 1000);',
        'build.cjs': "require('node:fs').writeFileSync('ran', ''); process.exit(1);",
        'src/main.txt': 'original',
        'src/build.cjs': "require('node:fs').writeFileSync('../ran', ''); process.exit(1);",
      });
      const { code, stderr } = await command(f, 'up').closed;
      assert.equal(code, 2, stderr);
      assert.equal(JSON.parse(stderr).error.code, 'RUN_UNSUPPORTED');
      await assert.rejects(readFile(join(f.tree, 'ran')), { code: 'ENOENT' });
      assert.equal(await readFile(join(f.tree, 'src', 'main.txt'), 'utf8'), 'original');
    });
  }
});
