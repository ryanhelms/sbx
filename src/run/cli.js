import { dockerBackend } from './docker.js';
import { collectRuns, downRun } from './supervisor.js';
import { runVersion } from './store.js';

export async function runCleanupCommand(command, values, id) {
  const engine = values['docker-socket'] === undefined ? undefined : dockerBackend(values['docker-socket']);
  const options = { store: values['run-store'], tree: values.tree, engine };
  try {
    return command === 'down'
      ? { version: runVersion, ...await downRun({ ...options, id }) }
      : await collectRuns({ ...options, apply: values.apply });
  } finally {
    engine?.close();
  }
}
