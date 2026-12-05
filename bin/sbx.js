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
  ${commandName} trust revoke --grant-store <directory> [--tree <directory>]`;
const options = {
  tree: { type: 'string' }, compose: { type: 'string' }, config: { type: 'string' },
  profile: { type: 'string' }, explain: { type: 'boolean' }, write: { type: 'boolean' },
  'grant-store': { type: 'string' }, 'linked-root': { type: 'string', multiple: true },
  'exec-dir': { type: 'string', multiple: true },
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
    const review = ['review', 'enroll'].includes(action);
    const trustFlags = values['linked-root'] || values['exec-dir'];
    const invalidTrust = isTrust
      ? !['review', 'enroll', 'check', 'revoke'].includes(action) || !values['grant-store'] ||
        (!review && trustFlags) || (action === 'revoke' && (values.compose || values.config || values.profile))
      : values['grant-store'] || trustFlags;
    if (positionals.length !== (isTrust ? 2 : 1) || !['inventory', 'init', 'validate', 'plan', 'trust'].includes(command) ||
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
        : { code: 'PLAN_FAILED', message: 'Could not complete plan compilation.' };
  console.error(JSON.stringify({ version: inventoryVersion, error: problem }));
  process.exitCode = invalidInput ? 2 : 1;
}
