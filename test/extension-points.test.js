import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createRegistry } from '../src/providers/registry.js';
import { checkRecipe, isOfficial, listRecipes, matchRecipe } from '../src/recipes/index.js';
import { evidenceSource, evidenceSources, linuxOwnership } from '../src/run/ownership.js';
import { missingCapabilities, requiredCapabilities, runtimeProviders, supports } from '../src/run/providers.js';
import { seeders } from '../src/seed/index.js';
import { seedWith } from '../src/seed/steps.js';
import { readSource, sourceReaders } from '../src/sources/index.js';

const launcher = fileURLToPath(new URL('../bin/sbx.js', import.meta.url));

test('a registry checks provider shape, refuses duplicates and names known types', () => {
  const registry = createRegistry('widget', ['make']);
  assert.throws(() => registry.register({ type: 'Bad', make() {} }), { code: 'PROVIDER_INVALID' });
  assert.throws(() => registry.register({ type: 'plain' }), { code: 'PROVIDER_INVALID' });
  registry.register({ type: 'plain', make() {} });
  assert.throws(() => registry.register({ type: 'plain', make() {} }), { code: 'PROVIDER_CONFLICT' });
  assert.throws(() => registry.get('other'), (error) => error.code === 'PROVIDER_UNKNOWN' && /Known: plain/.test(error.message));
  assert.deepEqual(registry.types(), ['plain']);
});

test('source readers are chosen by kind, and their output shape is checked', async (t) => {
  assert.deepEqual(sourceReaders.types(), ['compose', 'overlay']);
  const root = await mkdtemp(join(tmpdir(), 'sbx-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'compose.yaml'), 'services:\n  cache:\n    image: redis:7\n');
  const compose = await readSource(root, { kind: 'compose' });
  assert.equal(compose.source.kind, 'compose');
  assert.deepEqual(compose.workloads.map(({ id, image }) => [id, image]), [['cache', 'redis:7']]);
  const overlay = await readSource(root, { kind: 'overlay', configFile: 'sandbox.yaml' });
  assert.deepEqual(overlay, { source: { kind: 'overlay', path: 'sandbox.yaml' }, workloads: [], storage: [] });
  await assert.rejects(readSource(root, { kind: 'procfile' }), { code: 'PROVIDER_UNKNOWN' });
});

test('built-in recipes load from schema-checked data and keep their earlier behavior', () => {
  const { recipes } = listRecipes();
  assert.deepEqual(recipes.map(({ image }) => image).sort(), ['postgres', 'redis']);
  const postgres = matchRecipe('docker.io/library/postgres:16@sha256:' + 'a'.repeat(64));
  assert.equal(postgres.seeder, 'postgres');
  assert.deepEqual(postgres.generated, [{ key: 'POSTGRES_PASSWORD', bytes: 24, encoding: 'hex' }]);
  assert.equal(matchRecipe('redis').image, 'redis');
  assert.equal(matchRecipe('example.com/postgres:16'), undefined);
  assert.equal(matchRecipe('postgresql'), undefined);
  assert.equal(isOfficial('library/redis:7', 'redis'), true);
  assert.throws(() => checkRecipe({ apiVersion: 'recipe/v1alpha1', image: 'x', generated: [], secret: 'no' }, 'test'),
    { code: 'RECIPE_INVALID' });
});

test('sbx recipes lists each recipe with its source', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [launcher, 'recipes']);
  const result = JSON.parse(stdout);
  assert.deepEqual(result.sources, ['builtin']);
  assert.ok(result.recipes.some(({ image, seeder }) => image === 'postgres' && seeder === 'postgres'));
  await assert.rejects(promisify(execFile)(process.execPath, [launcher, 'recipes', '--tree', '.']), { code: 2 });
});

test('runtime providers declare capabilities, and a plan names what it needs', () => {
  assert.deepEqual(runtimeProviders.types(), ['docker', 'native']);
  const plan = { capabilities: {
    containers: [{ id: 'db', ports: [{ target: 5432 }], storage: [{ target: '/data' }] }],
    probes: [{ id: 'db', probe: { test: ['CMD', 'true'] } }],
    jobs: [{ id: 'fill', seed: { database: 'db' } }],
  } };
  assert.deepEqual(requiredCapabilities(plan).map(({ capability }) => capability).sort(),
    ['containers', 'exec', 'images', 'networks', 'publish', 'state', 'volumes']);
  const limited = { capabilities: () => ['containers', 'networks', 'images', 'publish', 'volumes', 'state'] };
  assert.deepEqual(missingCapabilities(plan, limited), [{ capability: 'exec', workload: 'fill' }]);
  // An engine that lists no capabilities is judged by its methods, as before.
  assert.equal(supports({ exec() {} }, 'exec'), true);
  assert.equal(supports({}, 'exec'), false);
  assert.equal(supports(undefined, 'containers'), false);
});

test('seeders share one set of steps, and the dialect is swappable', async () => {
  assert.deepEqual(seeders.types(), ['postgres']);
  const calls = [];
  const memory = {
    type: 'memory', label: 'Memory',
    connect: () => (step) => step,
    catalog: async () => [
      { oid: 1, schema: 'app', name: 'teams', columns: [{ name: 'id', type: 'int4', notNull: true }], unique: [{ columns: ['id'] }], foreignKeys: [] },
      { oid: 2, schema: 'app', name: 'people', columns: [
        { name: 'id', type: 'int4', notNull: true }, { name: 'team', type: 'int4', notNull: true },
      ], unique: [{ columns: ['id'] }], foreignKeys: [{ schema: 'app', table: 'teams', columns: ['team'], references: ['id'] }] },
      { oid: 3, schema: 'app', name: 'remote', kind: 'f', columns: [], unique: [], foreignKeys: [] },
    ],
    hasRows: async () => false,
    keys: async () => [[1], [2], [3]],
    insert: async (_query, table, rows) => { calls.push([table.name, rows.length]); return { status: 'seeded', rows: rows.length }; },
    readable: (table) => table.kind !== 'f',
    excluded: (table) => (table.kind === 'f' ? 'SEED_FOREIGN_TABLE' : undefined),
  };
  const report = { seed: 1, tables: [] };
  await seedWith(memory, { schemas: ['app'], rows: 3, tables: {} }, report, undefined, AbortSignal.timeout(5_000));
  assert.deepEqual(calls, [['teams', 3], ['people', 3]]);
  assert.deepEqual(report.tables.map(({ table, status, reason }) => [table, status, reason]),
    [['people', 'seeded', undefined], ['remote', 'skipped', 'SEED_FOREIGN_TABLE'], ['teams', 'seeded', undefined]]);
});

test('ownership evidence comes from a registered source for the platform', () => {
  assert.deepEqual(evidenceSources.types(), ['darwin', 'linux']);
  assert.equal(evidenceSource('linux'), linuxOwnership);
  assert.notEqual(evidenceSource('darwin'), linuxOwnership);
});
