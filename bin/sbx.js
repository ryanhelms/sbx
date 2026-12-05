#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { commandName } from '../src/branding.js';
import { DiscoveryError } from '../src/errors.js';
import { inventoryVersion, readInventory } from '../src/inventory.js';

const usage = `Usage: ${commandName} inventory [--tree <directory>] [--compose <file>]`;
const options = { tree: { type: 'string' }, compose: { type: 'string' }, help: { type: 'boolean', short: 'h' } };

try {
  const { values, positionals } = parseArgs({ options, allowPositionals: true });
  if (values.help || process.argv.length === 2) {
    console.log(usage);
  } else {
    if (positionals.length !== 1 || positionals[0] !== 'inventory' || values.tree === '' || values.compose === '') {
      throw new DiscoveryError('INVALID_ARGUMENT', usage);
    }
    const inventory = await readInventory({ tree: values.tree, compose: values.compose });
    console.log(JSON.stringify(inventory, null, 2));
  }
} catch (error) {
  const argumentError = error.code?.startsWith('ERR_PARSE_ARGS_');
  const invalidInput = error instanceof DiscoveryError || argumentError;
  const problem = invalidInput
    ? { code: argumentError ? 'INVALID_ARGUMENT' : error.code, message: error.message, location: error.location }
    : { code: 'DISCOVERY_FAILED', message: 'Could not complete inventory discovery.' };
  console.error(JSON.stringify({ version: inventoryVersion, error: problem }));
  process.exitCode = invalidInput ? 2 : 1;
}
