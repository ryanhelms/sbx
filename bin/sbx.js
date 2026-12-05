#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { commandName } from '../src/branding.js';
import { DiscoveryError } from '../src/errors.js';
import { inventoryVersion, readInventory } from '../src/inventory.js';

const usage = `Usage:
  ${commandName} inventory [--tree <directory>] [--compose <file>]
  ${commandName} validate [--tree <directory>] [--config <file>] [--profile <name>]
  ${commandName} plan [--explain] [--tree <directory>] [--config <file>] [--profile <name>]
  ${commandName} init [--write] [--tree <directory>] [--config <file>] [--profile <name>]
  ${commandName} trust <review|enroll> --grant-store <directory> [--tree <directory>] [--config <file>] [--profile <name>]
      [--linked-root <directory>]... [--exec-dir <directory>]...
  ${commandName} trust check --grant-store <directory> [--tree <directory>] [--config <file>] [--profile <name>]
  ${commandName} trust revoke --grant-store <directory> [--tree <directory>]
  ${commandName} down <run-id> --run-store <directory> [--tree <directory>] [--docker-socket <path>]
  ${commandName} gc --run-store <directory> [--tree <directory>] [--docker-socket <path>] [--apply]`;
const options = {
  tree: { type: 'string' }, compose: { type: 'string' }, config: { type: 'string' },
  profile: { type: 'string' }, explain: { type: 'boolean' }, write: { type: 'boolean' },
  'grant-store': { type: 'string' }, 'linked-root': { type: 'string', multiple: true },
  'exec-dir': { type: 'string', multiple: true },
  'run-store': { type: 'string' }, 'docker-socket': { type: 'string' }, apply: { type: 'boolean' },
  json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
};

let command;
try {
  const { values, positionals } = parseArgs({ options, allowPositionals: true });
  if (values.help || process.argv.length === 2) {
    console.log(usage);
  } else {
    [command] = positionals;
    const action = positionals[1];
    const isTrust = command === 'trust';
    const isCleanup = command === 'down' || command === 'gc';
    const review = ['review', 'enroll'].includes(action);
    const trustFlags = values['linked-root'] || values['exec-dir'];
    const invalidTrust = isTrust
      ? !['review', 'enroll', 'check', 'revoke'].includes(action) || !values['grant-store'] ||
        (!review && trustFlags) || (action === 'revoke' && (values.compose || values.config || values.profile))
      : values['grant-store'] || trustFlags;
    const cleanupFlags = values['run-store'] || values['docker-socket'] || values.apply;
    const invalidCleanup = isCleanup
      ? !values['run-store'] || values.compose || values.config || values.profile || (command === 'down' && values.apply)
      : cleanupFlags;
    if (positionals.length !== (isTrust || command === 'down' ? 2 : 1) ||
        !['inventory', 'init', 'validate', 'plan', 'trust', 'down', 'gc'].includes(command) ||
        invalidCleanup ||
        invalidTrust || Object.values(values).flat().includes('') || (command !== 'plan' && values.explain) ||
        (command !== 'init' && values.write) || (command === 'inventory' && (values.config || values.profile))) {
      throw new DiscoveryError('INVALID_ARGUMENT', usage);
    }
    let result;
    if (command === 'inventory') {
      result = await readInventory({ tree: values.tree, compose: values.compose });
    } else if (isTrust) {
      const { trustCommand } = await import('../src/trust/cli.js');
      result = await trustCommand(action, values, fileURLToPath(import.meta.url));
    } else if (isCleanup) {
      const { runCleanupCommand } = await import('../src/run/cli.js');
      result = await runCleanupCommand(command, values, action);
      if (result.issues?.length || result.results?.some(({ issues }) => issues.length)) process.exitCode = 1;
    } else {
      const { compilePlan, initOverlay } = await import('../src/plan/compiler.js');
      if (command === 'init') {
        result = await initOverlay(values, values.write);
      } else {
        const { planReport } = await import('../src/plan/report.js');
        result = planReport(await compilePlan(values), command === 'validate' || values.explain);
      }
    }
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  const argumentError = error.code?.startsWith('ERR_PARSE_ARGS_');
  const invalidInput = error instanceof DiscoveryError || argumentError;
  const problem = invalidInput
    ? {
      code: argumentError ? 'INVALID_ARGUMENT' : error.code,
      message: argumentError ? usage : error.message, location: error.location, issues: error.issues,
    }
    : command === 'inventory'
      ? { code: 'DISCOVERY_FAILED', message: 'Could not complete inventory discovery.' }
      : command === 'trust'
        ? { code: 'TRUST_FAILED', message: 'Could not complete the trust operation.' }
        : command === 'down' || command === 'gc'
          ? { code: error.code ?? 'RUN_FAILED', message: 'Could not complete run reconciliation.' }
        : { code: 'PLAN_FAILED', message: 'Could not complete plan compilation.' };
  console.error(JSON.stringify({ version: inventoryVersion, error: problem }));
  process.exitCode = invalidInput ? 2 : 1;
}
