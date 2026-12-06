// An image source for the tests. Its settings say which ID it answers with, so a test decides what
// the "engine" holds. `record` names a file where it writes what a build was handed. The first
// argument names a fault.
import { readdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode] = process.argv.slice(2);
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const offered = mode === 'lookup' ? ['resolve'] : ['resolve', 'build'];
const answer = (id) => (id ? { result: { id } } : { error: { code: -32000, message: 'No such image' } });

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'shutdown') return process.exit(0);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, name: 'sample-image', methods: offered } });
  if (!offered.includes(method)) return send({ id, error: { code: -32601, message: 'Unknown method' } });
  const { settings, context, reference } = params;
  if (settings.record) {
    const entries = context ? readdirSync(context.directory, { recursive: true }).sort() : undefined;
    writeFileSync(settings.record, JSON.stringify({ method, reference, context, entries, settings, env: process.env, cwd: process.cwd() }));
  }
  if (mode === 'hang' && settings.id) return undefined;
  if (mode === 'big' && settings.id) return send({ id, result: { id: settings.id, volumes: ['x'.repeat(2 * 1024 * 1024)] } });
  if (mode === 'volumes' && settings.id) return send({ id, result: { id: settings.id, volumes: ['/host'] } });
  return send({ id, ...answer(method === 'build' ? settings.built : settings.id) });
});
