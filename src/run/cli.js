import { checkRun } from './checks.js';
import { dockerBackend } from './docker.js';
import { RunError } from './errors.js';
import { readRunLog } from './logs.js';
import { processAdapter } from './processes.js';
import { listRuns, runWorkloads } from './runtime.js';
import { collectRuns, downRun } from './supervisor.js';
import { runVersion } from './store.js';

export async function runCommand(command, values, id, launcher, onReady) {
  const options = { store: values['run-store'], tree: values.tree, all: values.all, id };
  if (command === 'ls') return listRuns(options);
  if (command === 'logs') return readRunLog(options);
  if (command === 'check') return checkRun(options);

  const engine = values['docker-socket'] === undefined ? undefined : dockerBackend(values['docker-socket']);
  try {
    if (command === 'up') {
      const stop = new AbortController();
      const cancel = () => stop.abort();
      process.on('SIGINT', cancel);
      process.on('SIGTERM', cancel);
      try {
        let reported = false;
        const { record, issues } = await runWorkloads(values, { launcher, grantStore: values['grant-store'] },
          { ...options, engine, signal: stop.signal, onReady: (result) => { reported = true; onReady(result); } });
        if (issues.length) throw new RunError('RUN_CLEANUP_PENDING', 'The run stopped with cleanup pending.',
          { runId: record.id, log: record.summary?.log, issues });
        if (reported) return undefined;
        const { id, generation, revision, status } = record;
        return { version: runVersion, id, generation, revision, status };
      } finally {
        process.off('SIGINT', cancel);
        process.off('SIGTERM', cancel);
      }
    }
    const cleanup = { ...options, engine, processes: processAdapter() };
    return command === 'down'
      ? { version: runVersion, ...await downRun(cleanup) }
      : await collectRuns({ ...cleanup, apply: values.apply });
  } finally {
    engine?.close();
  }
}
