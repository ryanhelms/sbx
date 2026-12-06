import { parseArgs } from 'node:util';
import { commandName } from '../branding.js';
import { DiscoveryError } from '../errors.js';
import { inventoryVersion } from '../inventory.js';
import { RunError } from '../run/errors.js';
import { failures, flag } from './options.js';

export const usageText = (registry) => `Usage:
${registry.list().flatMap(({ usage }) => usage).map((line) => `  ${commandName} ${line}`).join('\n')}

Grant store defaults to ~/.${commandName}-grants. Run store defaults to ~/.${commandName}-runs.
Plug-in store defaults to ~/.config/${commandName}/plugins. Commands that compile a plan or resolve providers also take --plugin-store.
Use ${commandName} ls to find the run ID when several runs match a tree.
Command results use versioned JSON. Errors and progress go to stderr.`;

// `--json` is accepted everywhere and changes only the help output.
const shared = { json: flag, help: { type: 'boolean', short: 'h' } };

function accepts(command, values, positionals) {
  const { min = 0, max = min } = command.positionals ?? {};
  return positionals.length >= min && positionals.length <= max &&
    (!command.actions || command.actions.includes(positionals[0])) &&
    Object.keys(values).every((name) => name === 'json' || Object.hasOwn(command.options, name)) &&
    !Object.values(values).flat().includes('') && (command.validate?.(values, positionals) ?? true);
}

// Runs one command line against the registry and returns the process exit code. A command's
// positionals are the words after its name. A command that streams writes its own lines with `out`.
export async function dispatch(registry, argv, { launcher, out = console.log, err = console.error } = {}) {
  const usage = usageText(registry);
  let command;
  try {
    const options = Object.assign({}, ...registry.list().map((entry) => entry.options), shared);
    const { values, positionals: [name, ...positionals] } = parseArgs({ args: argv, options, allowPositionals: true });
    if (values.help || !argv.length) {
      out(values.json ? JSON.stringify({ version: inventoryVersion, usage }) : usage);
      return 0;
    }
    if (registry.has(name)) command = registry.get(name);
    if (!command || !accepts(command, values, positionals)) throw new DiscoveryError('INVALID_ARGUMENT', usage);
    const print = (result) => out(JSON.stringify(result, null, 2));
    const result = await command.execute({ values, positionals, launcher, print, out });
    const exitCode = command.exitCode?.(result) ?? 0;
    if (result !== undefined) print(result);
    return exitCode;
  } catch (error) {
    const argumentError = error.code?.startsWith('ERR_PARSE_ARGS_');
    const invalidInput = error instanceof DiscoveryError || argumentError;
    const problem = invalidInput || error instanceof RunError
      ? {
        code: argumentError ? 'INVALID_ARGUMENT' : error.code,
        message: argumentError ? usage : error.message, location: error.location, issues: error.issues,
        runId: error.runId, step: error.step, log: error.log, exitCode: error.exitCode, seeds: error.seeds,
      }
      : { ...(command?.failure ?? failures.plan) };
    err(JSON.stringify({ version: inventoryVersion, error: problem }));
    return invalidInput ? 2 : 1;
  }
}
