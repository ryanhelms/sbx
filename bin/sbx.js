#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { commandName } from '../src/branding.js';
import { DiscoveryError } from '../src/errors.js';
import { inventoryVersion, readInventory } from '../src/inventory.js';
import { RunError } from '../src/run/errors.js';

const usage = `Usage:
  ${commandName} inventory [--tree <directory>] [--compose <file>]
  ${commandName} doctor [--tree <directory>] [--config <file>] [--profile <name>] [--docker-socket <path>]
  ${commandName} validate [--tree <directory>] [--config <file>] [--profile <name>]
  ${commandName} plan [--explain] [--tree <directory>] [--config <file>] [--profile <name>]
  ${commandName} init [--write] [--tree <directory>] [--config <file>] [--profile <name>]
  ${commandName} trust <review|enroll> [--grant-store <directory>] [--tree <directory>] [--config <file>] [--profile <name>]
      [--linked-root <directory>]... [--exec-dir <directory>]...
  ${commandName} trust check [--grant-store <directory>] [--tree <directory>] [--config <file>] [--profile <name>]
  ${commandName} trust revoke [--grant-store <directory>] [--tree <directory>]
  ${commandName} up [--grant-store <directory>] [--run-store <directory>] [--tree <directory>] [--config <file>]
      [--profile <name>] [--docker-socket <path>] [--seed <number>]
  ${commandName} ls [--run-store <directory>] [--tree <directory> | --all]
  ${commandName} check [<run-id>] [--run-store <directory>] [--tree <directory>]
  ${commandName} logins [<run-id>] [--run-store <directory>] [--tree <directory>]
  ${commandName} logs <run-id> [--run-store <directory>] [--tree <directory>]
  ${commandName} down [<run-id>] [--run-store <directory>] [--tree <directory>] [--docker-socket <path>]
  ${commandName} gc [--run-store <directory>] [--tree <directory>] [--docker-socket <path>] [--apply]
  ${commandName} recipes [--tree <directory>]

Grant store defaults to ~/.${commandName}-grants. Run store defaults to ~/.${commandName}-runs.
Use ${commandName} ls to find the run ID when several runs match a tree.
Command results use versioned JSON. Errors and progress go to stderr.`;
const options = {
  tree: { type: 'string' }, compose: { type: 'string' }, config: { type: 'string' },
  profile: { type: 'string' }, explain: { type: 'boolean' }, write: { type: 'boolean' },
  'grant-store': { type: 'string' }, 'linked-root': { type: 'string', multiple: true },
  'exec-dir': { type: 'string', multiple: true },
  'run-store': { type: 'string' }, 'docker-socket': { type: 'string' }, apply: { type: 'boolean' },
  all: { type: 'boolean' }, seed: { type: 'string' },
  json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
};

let command;
try {
  const { values, positionals } = parseArgs({ options, allowPositionals: true });
  if (values.help || process.argv.length === 2) {
    console.log(values.json ? JSON.stringify({ version: inventoryVersion, usage }) : usage);
  } else {
    [command] = positionals;
    const action = positionals[1];
    const isTrust = command === 'trust';
    const isDoctor = command === 'doctor';
    const isCleanup = command === 'down' || command === 'gc';
    const isRun = isCleanup || ['up', 'ls', 'logs', 'logins', 'check'].includes(command);
    const review = ['review', 'enroll'].includes(action);
    const trustFlags = values['linked-root'] || values['exec-dir'];
    const invalidTrust = isTrust
      ? !['review', 'enroll', 'check', 'revoke'].includes(action) ||
        (!review && trustFlags) || (action === 'revoke' && (values.compose || values.config || values.profile))
      : trustFlags || (command !== 'up' && values['grant-store']);
    const invalidRun = isRun
      ? (command !== 'up' && (values.compose || values.config || values.profile)) ||
        (values['docker-socket'] && !isCleanup && command !== 'up')
      : values['run-store'] || (!isDoctor && values['docker-socket']);
    const expectsAction = isTrust || command === 'logs';
    const acceptsRunId = ['check', 'down', 'logins'].includes(command);
    const validPositionals = expectsAction ? positionals.length === 2
      : positionals.length === 1 || (acceptsRunId && positionals.length === 2);
    const invalidSeed = values.seed !== undefined && (command !== 'up' ||
      !/^-?\d+$/.test(values.seed) || !Number.isSafeInteger(Number(values.seed)));
    if (!validPositionals || invalidSeed ||
        !['inventory', 'doctor', 'init', 'validate', 'plan', 'trust', 'up', 'ls', 'logs', 'logins', 'check', 'down', 'gc', 'recipes'].includes(command) ||
        (command === 'recipes' && Object.keys(values).some((name) => name !== 'tree' && name !== 'json')) ||
        invalidRun || (values.apply && command !== 'gc') || (values.all && (command !== 'ls' || values.tree)) ||
        invalidTrust || Object.values(values).flat().includes('') || (command !== 'plan' && values.explain) ||
        (command !== 'init' && values.write) || (command === 'inventory' && (values.config || values.profile))) {
      throw new DiscoveryError('INVALID_ARGUMENT', usage);
    }
    if (values.seed !== undefined) values.seed = Number(values.seed);
    let result;
    if (command === 'recipes') {
      const { recipeReport } = await import('../src/recipes/report.js');
      result = await recipeReport(values);
    } else if (command === 'inventory') {
      result = await readInventory({ tree: values.tree, compose: values.compose });
    } else if (isDoctor) {
      const { doctor } = await import('../src/run/doctor.js');
      result = await doctor(values);
      if (result.prerequisites.some(({ status }) => status === 'missing')) process.exitCode = 1;
    } else if (isTrust) {
      const { trustCommand } = await import('../src/trust/cli.js');
      result = await trustCommand(action, values, fileURLToPath(import.meta.url));
    } else if (isRun) {
      const { runCommand } = await import('../src/run/cli.js');
      result = await runCommand(command, values, action, fileURLToPath(import.meta.url),
        (ready) => console.log(JSON.stringify(ready, null, 2)));
      if (result?.issues?.length || result?.results?.some(({ issues }) => issues.length) ||
          result?.checks?.some(({ status }) => status === 'failed')) process.exitCode = 1;
    } else {
      const { compilePlan, initOverlay } = await import('../src/plan/compiler.js');
      if (command === 'init') {
        result = await initOverlay(values, values.write);
      } else {
        const { planReport } = await import('../src/plan/report.js');
        result = planReport(await compilePlan(values), command === 'validate' || values.explain);
      }
    }
    if (result !== undefined) console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  const argumentError = error.code?.startsWith('ERR_PARSE_ARGS_');
  const invalidInput = error instanceof DiscoveryError || argumentError;
  const problem = invalidInput || error instanceof RunError
    ? {
      code: argumentError ? 'INVALID_ARGUMENT' : error.code,
      message: argumentError ? usage : error.message, location: error.location, issues: error.issues,
      runId: error.runId, step: error.step, log: error.log, exitCode: error.exitCode, seeds: error.seeds,
    }
    : command === 'inventory'
      ? { code: 'DISCOVERY_FAILED', message: 'Could not complete inventory discovery.' }
      : command === 'trust'
        ? { code: 'TRUST_FAILED', message: 'Could not complete the trust operation.' }
        : ['down', 'gc', 'up', 'ls', 'logs', 'logins', 'check'].includes(command)
          ? { code: 'RUN_FAILED', message: 'Could not complete the run operation.' }
        : { code: 'PLAN_FAILED', message: 'Could not complete plan compilation.' };
  console.error(JSON.stringify({ version: inventoryVersion, error: problem }));
  process.exitCode = invalidInput ? 2 : 1;
}
