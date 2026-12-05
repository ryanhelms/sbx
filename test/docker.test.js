import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { enrollTrust, reviewTrust } from '../src/trust/index.js';

test('local Docker publishes on loopback and leaves a foreign sentinel running', {
  skip: process.env.SBX_TEST_DOCKER !== '1',
  timeout: 60_000,
}, async (t) => {
  const { dockerBackend } = await import('../src/run/docker.js');
  const { startDockerRun, downRun } = await import('../src/run/supervisor.js');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-docker-')));
  const authority = {
    launcher: fileURLToPath(new URL('../bin/sbx.js', import.meta.url)),
    grantStore: join(base, 'grants'),
  };
  const tree = join(base, 'tree');
  const socket = process.env.SBX_TEST_DOCKER_SOCKET;
  const runs = [];
  try {
    await mkdir(authority.grantStore, { mode: 0o700 });
    await mkdir(tree);
    await writeFile(join(tree, 'compose.yaml'), `services:
  lamp:
    image: busybox:1.37
    command: [httpd, -f, -p, "8093", -h, /www]
    ports: [8093]
    volumes: [paper:/www]
volumes:
  paper:
`);
    const { reviewId } = await reviewTrust({ tree }, authority);
    await enrollTrust({ tree }, authority, reviewId);
    for (const label of ['sentinel', 'subject']) {
      const store = join(base, label);
      await mkdir(store, { mode: 0o700 });
      const fixture = { store, tree };
      runs.push(fixture);
      const engine = dockerBackend(socket);
      try {
        const started = await startDockerRun({ tree }, authority, { ...fixture, engine });
        fixture.id = started.record.id;
        fixture.resources = started.record.resources;
        fixture.ports = started.result.publications;
        t.diagnostic(label + ' created ' + JSON.stringify(fixture.resources.map(({ kind, id, name }) => ({ kind, id, name }))));
      } catch (error) {
        fixture.id = error.runId;
        throw error;
      } finally {
        engine.close();
      }
    }
    const [sentinel, subject] = runs;
    const [{ host, port }] = subject.ports;
    assert.equal(host, '127.0.0.1');
    assert.ok(Number.isInteger(port) && port > 0);
    const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 404); // BusyBox responds, and the run-owned document root is empty.
    await response.body.cancel();
    for (const { family, address, internal } of Object.values(networkInterfaces()).flat()) {
      if (family === 'IPv4' && !internal) {
        await assert.rejects(fetch(`http://${address}:${port}/`, { signal: AbortSignal.timeout(1200) }));
      }
    }
    await remove(subject);
    const [{ port: sentinelPort }] = sentinel.ports;
    const alive = await fetch(`http://127.0.0.1:${sentinelPort}/`, { signal: AbortSignal.timeout(2000) });
    assert.equal(alive.status, 404);
    await alive.body.cancel();
  } finally {
    try {
      const cleaned = await Promise.allSettled(runs.toReversed().map(remove));
      const failures = cleaned.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
      if (failures.length) throw new AggregateError(failures, 'Docker cleanup is pending in ' + base);
    } catch (error) {
      t.diagnostic(error.message);
      throw error;
    }
    await rm(base, { force: true, recursive: true });
  }

  async function remove(fixture) {
    if (!fixture.id) return;
    const engine = dockerBackend(socket);
    try {
      const result = await downRun({ ...fixture, engine });
      assert.deepEqual(result.issues, []);
      for (const { kind, id } of result.record.resources) assert.equal(await engine.inspect(kind, id), null);
      t.diagnostic('removed ' + JSON.stringify(result.record.resources.map(({ kind, id }) => ({ kind, id }))));
      fixture.id = undefined;
    } finally {
      engine.close();
    }
  }
});
