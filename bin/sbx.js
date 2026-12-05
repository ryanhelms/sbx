#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { commandName } from '../src/branding.js';
import { DiscoveryError } from '../src/errors.js';
import { inventoryVersion, readInventory } from '../src/inventory.js';

const usage = `Usage:
  ${commandName} inventory [--tree <directory>] [--compose <file>]
  ${commandName} validate [--tree <directory>] [--config <file>] [--profile <name>]
  ${commandName} plan [--explain] [--tree <directory>] [--config <file>] [--profile <name>]
  ${commandName} init [--write] [--tree <directory>] [--config <file>] [--profile <name>]`;
const options = {
  tree: { type: 'string' }, compose: { type: 'string' }, config: { type: 'string' },
  profile: { type: 'string' }, explain: { type: 'boolean' }, write: { type: 'boolean' },
  json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
};

let command;
try {
  const { values, positionals } = parseArgs({ options, allowPositionals: true });
  if (values.help || process.argv.length === 2) {
    console.log(usage);
  } else {
    [command] = positionals;
    if (positionals.length !== 1 || !['inventory', 'init', 'validate', 'plan'].includes(command) ||
        Object.values(values).includes('') || (command !== 'plan' && values.explain) ||
        (command !== 'init' && values.write) || (command === 'inventory' && (values.config || values.profile))) {
      throw new DiscoveryError('INVALID_ARGUMENT', usage);
    }
    let result;
    if (command === 'inventory') {
      result = await readInventory({ tree: values.tree, compose: values.compose });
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
      : { code: 'PLAN_FAILED', message: 'Could not complete plan compilation.' };
  console.error(JSON.stringify({ version: inventoryVersion, error: problem }));
  process.exitCode = invalidInput ? 2 : 1;
}
