import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { DiscoveryError } from '../errors.js';
import { withApprovedPlan } from '../trust/index.js';
import { RunError } from './errors.js';
import { isProcessIdentity, kinds, marks, objectName, openRunStore, runVersion, scopedTree } from './store.js';
import { launchContainers } from './containers.js';

const conflicts = {
  CREATION_UNCERTAIN: 'No create reply was recorded. The object may exist.',
  ENGINE_CHANGED: 'The local engine identity differs from the run journal.',
  ENGINE_UNAVAILABLE: 'The recorded engine could not be verified.',
  OWNERSHIP_MISMATCH: 'The exact ID, ownership marks or creation identity differ.',
  PROCESS_IDENTITY_CHANGED: 'The PID now has a different start identity.',
  PROCESS_UNAVAILABLE: 'The process identity or stop result could not be verified.',
  REMOVE_FAILED: 'The owned object could not be removed.',
};

function issue(code, resource = {}) {
  return { code, message: conflicts[code], ...resource };
}

function matches(expected, actual) {
  return actual.id === expected.id && actual.stamp === expected.stamp && actual.labels &&
    Object.entries(expected.labels).every(([key, value]) => actual.labels[key] === value);
}

function expectedFor(run, resource) {
  return { id: resource.id, stamp: resource.stamp, labels: marks(run, resource) };
}

async function checkEngine(record, engine) {
  try {
    return (await engine?.identify()) === record.engine ? null :
      issue(engine ? 'ENGINE_CHANGED' : 'ENGINE_UNAVAILABLE');
  } catch {
    return issue('ENGINE_UNAVAILABLE');
  }
}

function journalController(store, record, engine) {
  let pending = Promise.resolve();
  let closed = false;
  function serialize(effect) {
    if (closed) throw new RunError('RUN_CLOSED', 'This supervisor mutation scope is closed.');
    pending = pending.then(effect);
    return pending;
  }

  async function pinEngine() {
    const identity = await engine?.identify();
    if (typeof identity !== 'string' || !identity) {
      throw new RunError('ENGINE_UNAVAILABLE', 'An explicitly accepted local engine is required.');
    }
    if (record.engine === identity) return;
    if (record.engine !== null) throw new RunError('ENGINE_CHANGED', conflicts.ENGINE_CHANGED);
    record.engine = identity;
    await store.save(record);
  }

  async function verified(kind, id) {
    const resource = record.resources.find((item) =>
      item.id === id && item.kind === kind && item.state === 'recorded');
    const live = resource && await engine.inspect(kind, id);
    const expected = resource && expectedFor(record, resource);
    if (!live || !matches(expected, live)) throw new RunError('OWNERSHIP_MISMATCH', conflicts.OWNERSHIP_MISMATCH);
    return expected;
  }

  return {
    close() {
      closed = true;
      return pending;
    },
    run: {
      id: record.id,
      pinEngine: () => serialize(pinEngine),
      create(kind, logical, options) {
        return serialize(async () => {
          if (!kinds.includes(kind) || typeof logical !== 'string') throw new TypeError('Invalid journal resource.');
          await pinEngine();
          if (kind === 'container' && options) {
            await verified('network', options.network);
            for (const { id } of options.mounts) await verified('volume', id);
          }
          const resource = { kind, logical, token: randomUUID(), state: 'intent' };
          resource.name = objectName(record, resource);
          record.resources.push(resource);
          await store.save(record);

          const labels = marks(record, resource);
          let reply;
          try {
            reply = await engine.create(kind, { name: resource.name, labels, options });
          } catch (error) {
            // Only an explicit refusal retires the intent. A lost reply stays on record.
            if (error.refused === true) {
              record.resources.splice(record.resources.indexOf(resource), 1);
              await store.save(record);
            }
            throw error;
          }
          const { id, stamp } = reply;
          if (typeof id !== 'string' || !id || (stamp !== undefined && typeof stamp !== 'string')) {
            throw new RunError('CREATION_UNCERTAIN', conflicts.CREATION_UNCERTAIN);
          }
          resource.id = id;
          resource.stamp = stamp;
          resource.state = 'recorded';
          await store.save(record);

          await verified(kind, id);
          return id;
        });
      },
      startContainer(id) {
        return serialize(async () => {
          await pinEngine();
          return engine.start(id, await verified('container', id));
        });
      },
      recordProcess(identity) {
        return serialize(async () => {
          if (!isProcessIdentity(identity) || record.processes.some(({ pid }) => pid === identity.pid)) {
            throw new TypeError('Record one verified start identity per PID.');
          }
          const { pid, start } = identity;
          record.processes.push({ pid, start, state: 'recorded' });
          await store.save(record);
        });
      },
    },
  };
}

export async function superviseRun(options, authority, {
  store: path, engine, processes, clock = Date.now,
}, effect) {
  return withApprovedPlan(options, authority, async ({ plan, executables }) => {
    const { root: tree, git } = plan.inventory.tree;
    const grantStore = await realpath(authority.grantStore);
    const store = await openRunStore(path, {
      initialize: true, roots: [tree, git?.commonDir, grantStore].filter(Boolean),
    });
    const createdAt = clock();
    const { ttlSeconds, expireWhenTreeVanishes } = plan.instance;
    const record = {
      version: runVersion, id: randomUUID(), storeId: store.id, generation: randomUUID(), tree,
      revision: git?.revision ?? null, createdAt, expiresAt: ttlSeconds === undefined ? null : createdAt + ttlSeconds * 1000,
      expireWhenTreeVanishes, status: 'starting', engine: null, resources: [], processes: [],
    };
    return store.lock(record.id, async () => {
      await store.save(record);
      const controller = journalController(store, record, engine);
      try {
        const result = await effect({ plan, executables, run: controller.run });
        await controller.close();
        record.status = 'unknown';
        await store.save(record);
        return { record, result };
      } catch (error) {
        await controller.close().catch(() => {});
        const failure = error instanceof RunError || error instanceof DiscoveryError
          ? error : new RunError('RUN_START_FAILED', 'The run stopped during startup.');
        try {
          const { issues } = await reconcile(store, record, { engine, processes }, 'failed');
          failure.issues = issues;
        } catch {
          failure.issues = [issue('REMOVE_FAILED')];
        }
        failure.runId = record.id;
        throw failure;
      }
    }, true);
  });
}

export function startDockerRun(options, authority, runtime) {
  return superviseRun(options, authority, runtime, ({ plan, run }) => launchContainers(plan, run, runtime.engine));
}

// The adapter must return a handle bound to the inspected lifetime, and stop must
// use that handle or revalidate it atomically. This layer never sends a PID signal.
async function stopProcess(item, processes) {
  if (!processes) return 'PROCESS_UNAVAILABLE';
  try {
    const actual = await processes.inspect(item.pid);
    if (actual === null) return null;
    if (!isProcessIdentity(actual) || actual.handle == null) return 'PROCESS_UNAVAILABLE';
    if (item.pid !== actual.pid || item.start !== actual.start) return 'PROCESS_IDENTITY_CHANGED';
    await processes.stop(actual.handle);
    return null;
  } catch {
    return 'PROCESS_UNAVAILABLE';
  }
}

async function reconcile(store, record, { engine, processes }, complete = 'stopped') {
  const issues = [];
  if (record.status === 'stopped') return { record, issues };
  record.status = 'stopping';
  await store.save(record);

  for (const item of record.processes.toReversed()) {
    if (item.state === 'removed') continue;
    const failure = await stopProcess(item, processes);
    if (failure) {
      issues.push(issue(failure, { pid: item.pid }));
      continue;
    }
    item.state = 'removed';
    await store.save(record);
  }

  const resources = record.resources.filter(({ state }) => state !== 'removed').toReversed();
  const engineProblem = resources.some(({ id }) => id) ? await checkEngine(record, engine) : null;
  if (engineProblem) issues.push(engineProblem);
  for (const resource of resources) {
    const { kind, logical, id } = resource;
    if (!id) {
      issues.push(issue('CREATION_UNCERTAIN', { kind, logical, name: resource.name }));
      continue;
    }
    if (engineProblem) continue;
    const expected = expectedFor(record, resource);
    try {
      const live = await engine.inspect(kind, id);
      if (live !== null) {
        if (!live || !matches(expected, live)) {
          issues.push(issue('OWNERSHIP_MISMATCH', { kind, id }));
          continue;
        }
        await engine.remove(kind, id, expected);
      }
    } catch (error) {
      const code = ['ENGINE_UNAVAILABLE', 'OWNERSHIP_MISMATCH'].includes(error.code) ? error.code : 'REMOVE_FAILED';
      issues.push(issue(code, { kind, id }));
      continue;
    }
    resource.state = 'removed';
    await store.save(record);
  }
  record.status = issues.length ? 'stopping' : complete;
  await store.save(record);
  return { record, issues };
}

export async function downRun({ store: path, tree: input, id, engine, processes }) {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const record = await store.read(id);
  if (record.tree !== tree) throw new DiscoveryError('RUN_TREE_MISMATCH', 'The run belongs to a different tree.');
  return store.lock(id, async () => reconcile(store, await store.read(id), { engine, processes }));
}

async function isDead(record, { engine, processes }) {
  const children = record.processes.filter(({ state }) => state === 'recorded');
  const containers = record.resources.filter(({ kind, state }) => kind === 'container' && state !== 'removed');
  if (children.length + containers.length === 0) return false;
  try {
    for (const child of children) {
      const live = await processes?.inspect(child.pid);
      if (live !== null && (!isProcessIdentity(live) || live.pid !== child.pid || child.start === live.start)) return false;
    }
    if (containers.length && await checkEngine(record, engine)) return false;
    for (const resource of containers) {
      if (!resource.id) return false;
      const live = await engine.inspect('container', resource.id);
      if (live !== null && (!live || !matches(expectedFor(record, resource), live) || live.running !== false)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function eligible(record, clock, runtime) {
  if (record.status === 'stopped') return null;
  if (record.status === 'stopping') return 'pending';
  if (record.status === 'failed') return 'failed';
  if (record.expiresAt !== null && record.expiresAt <= clock()) return 'expired';
  if (record.expireWhenTreeVanishes) {
    try {
      await stat(record.tree);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return 'tree-vanished';
      throw error;
    }
  }
  if (record.status === 'starting') return 'interrupted';
  if (await isDead(record, runtime)) return 'dead';
  return null;
}

export async function collectRuns({ store: path, tree: input, apply = false, clock = Date.now, engine, processes }) {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const report = { version: runVersion, apply, candidates: [], results: [] };
  const runtime = { engine, processes };
  for (const id of await store.ids()) {
    try {
      if ((await store.read(id)).tree !== tree) continue;
      await store.lock(id, async () => {
        const record = await store.read(id);
        const reason = await eligible(record, clock, runtime);
        if (!reason) return;
        report.candidates.push({ id, reason });
        if (apply) report.results.push(await reconcile(store, record, runtime));
      });
    } catch (error) {
      if (error.code !== 'RUN_BUSY') {
        report.results.push({ id, issues: [{ code: error.code ?? 'RUN_FAILED', message: 'Could not read or reconcile this run.' }] });
      }
    }
  }
  return report;
}
