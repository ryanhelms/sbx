import { httpAssertion } from '../checks.js';
import { RunError } from '../errors.js';
import { ownershipCode } from '../ownership.js';
import { problem } from '../probes.js';
import { references } from '../values.js';
import { startProcess, waitCommand } from './commands.js';
import { configurationStillApproved } from './lifecycle.js';
import { endpointFor } from './listeners.js';
import { nativeOwnershipFailure } from './readiness.js';

const checkTimeout = (value) => Math.min(value ?? 5_000, 30_000);

export async function executeChecks(ctx, batchSignal) {
  const { live, plan, workloads, values, listeners, run } = ctx;
  try {
    await configurationStillApproved(ctx);
  } catch {
    throw new RunError('CHECK_APPROVAL', 'The run plan or grant changed.');
  }
  // Checks judge the run as it is now, including what they reach through a listener.
  for (const [id, current] of live) {
    if (current.readyAt !== undefined && !current.child?.result) await nativeOwnershipFailure(ctx, id, current);
  }
  const checks = [];
  for (const check of plan.checks) {
    batchSignal.throwIfAborted();
    const deadline = AbortSignal.timeout(checkTimeout(check.timeoutMs));
    const attempt = AbortSignal.any([batchSignal, deadline]);
    let result;
    try {
      if (check.argv) {
        const direct = new Set([...check.argv, ...Object.values(check.environment)].flatMap(references)
          .filter(({ phase, target }) => phase === 'hostEndpoint' && workloads.get(target)?.run === 'native')
          .map(({ target }) => target));
        for (const id of direct) {
          // No endpoint means the workload is gone or not ready; a lost one throws its own code.
          if (!await endpointFor(ctx, id, 0)) throw problem('CHECK_UNAVAILABLE', id);
        }
        const workload = { id: check.id, location: check.location, cwd: '.',
          environment: Object.entries(check.environment).map(([key, value]) => ({ key, value, location: check.location })) };
        const child = await startProcess(ctx, workload, 'check', values.argv(check.argv, workload), {}, attempt);
        const exit = await waitCommand(ctx, child, checkTimeout(check.timeoutMs), attempt);
        result = exit?.code === 0 ? { exitCode: 0 }
          : exit ? { code: 'CHECK_EXIT', exitCode: exit.code } : { code: 'CHECK_TIMEOUT' };
      } else {
        result = await httpAssertion(check, values, ({ phase, target }) =>
          phase === 'listener' ? listeners.get(target) : endpointFor(ctx, target, 0), attempt, run);
      }
    } catch (error) {
      batchSignal.throwIfAborted();
      result = { code: [ownershipCode, 'CHECK_BODY_LIMIT'].includes(error.code) ? error.code :
        deadline.aborted ? 'CHECK_TIMEOUT' : 'CHECK_UNAVAILABLE' };
    }
    checks.push({ id: check.id, kind: check.argv ? 'argv' : 'http', status: result.code ? 'failed' : 'passed',
      ...result, ...(result.code && { location: check.location }) });
  }
  run.emit('check', { checks: checks.map(({ id, status, code }) => ({ id, status, code })) });
  return checks;
}
