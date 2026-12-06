import { lstat } from 'node:fs/promises';
import { DiscoveryError } from '../errors.js';
import { defaultGrantStore, defaultRunStore } from '../stores.js';
import { engineFlags, resolveProviders } from '../wiring/index.js';
import { checkRun } from './checks.js';
import { RunError } from './errors.js';
import { readRunLogins } from './logins.js';
import { readRunLog } from './logs.js';
import { listRuns, runWorkloads } from './runtime.js';
import { readRunStatus, watchRunEvents } from './status.js';
import { collectRuns, downRun } from './supervisor.js';
import { runVersion, scopedTree } from './store.js';

const absent = (path) => lstat(path).then(() => false, (error) => {
  if (error.code === 'ENOENT') return true;
  throw error;
});

// The default run store appears with the first `up`. A store the caller names must exist.
async function beforeFirstRun(command, values) {
  if (!values.all) await scopedTree(values.tree);
  if (command === 'ls') return { version: runVersion, runs: [], pending: [] };
  if (command === 'gc') return { version: runVersion, apply: Boolean(values.apply), candidates: [], results: [] };
  throw new DiscoveryError('RUN_NOT_FOUND', 'No run has been recorded yet.');
}

export async function runCommand(command, values, id, launcher, onReady, write) {
  const options = { store: values['run-store'] ?? defaultRunStore(), tree: values.tree, all: values.all, id };
  if (command !== 'up' && values['run-store'] === undefined && await absent(options.store)) {
    return beforeFirstRun(command, values);
  }
  if (command === 'ls') return listRuns(options);
  if (command === 'logins') return readRunLogins(options);
  if (command === 'logs') return readRunLog(options);
  if (command === 'check') return checkRun(options);
  if (command === 'status') {
    if (!values.watch) return readRunStatus(options);
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.on('SIGINT', cancel);
    try {
      return await watchRunEvents({ ...options, signal: stop.signal, write });
    } finally {
      process.off('SIGINT', cancel);
    }
  }

  // `up` reads the checkout's settings. Cleanup reads only machine-owned files, so a checkout cannot break it.
  const providers = await resolveProviders({
    tree: values.tree, profile: values.profile, flags: engineFlags(values), repo: command === 'up',
  });
  const engine = providers.open('runtime');
  try {
    if (command === 'up') {
      const stop = new AbortController();
      const cancel = () => stop.abort();
      process.on('SIGINT', cancel);
      process.on('SIGTERM', cancel);
      try {
        let reported = false;
        const authority = { launcher, grantStore: values['grant-store'] ?? defaultGrantStore() };
        const { record, issues } = await runWorkloads(values, authority, {
          ...options, engine, createStore: values['run-store'] === undefined, signal: stop.signal,
          onReady: (result) => { reported = true; onReady(result); },
        });
        if (issues.length) throw new RunError('RUN_CLEANUP_PENDING', 'The run stopped with cleanup pending.',
          { runId: record.id, log: record.summary?.log, issues });
        if (reported) return undefined;
        const { id, generation, revision, status } = record;
        return { version: runVersion, id, generation, revision, status, seeds: record.summary?.seeds };
      } finally {
        process.off('SIGINT', cancel);
        process.off('SIGTERM', cancel);
      }
    }
    const cleanup = { ...options, engine, processes: providers.open('processes') };
    return command === 'down'
      ? { version: runVersion, ...await downRun(cleanup) }
      : await collectRuns({ ...cleanup, apply: values.apply });
  } finally {
    engine?.close();
  }
}
