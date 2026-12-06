// A seeder dialect for an invented database client, `tinydb`. It builds one argv per step and
// reads what the client printed: one JSON value per line. It never reaches a database itself.
// The first argument names a fault for the tests.
import { createInterface } from 'node:readline';

const [mode] = process.argv.slice(2);
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const quote = (name) => '"' + name.replaceAll('"', '""') + '"';
const target = ({ schema, name }) => quote(schema) + '.' + quote(name);

const statements = {
  catalog: ({ settings }) => 'CATALOG ' + settings.schemas.map(quote).join(','),
  hasRows: ({ table }) => 'COUNT ' + target(table),
  keys: ({ table, columns }) => 'KEYS ' + target(table) + ' ' + columns.map(quote).join(','),
  insert: ({ table, rows }) => 'INSERT ' + target(table) + ' ' + JSON.stringify(rows),
};

function parse({ op, output: { code, stdout } }) {
  const lines = stdout.split('\n').filter(Boolean).map((text) => JSON.parse(text));
  if (code !== 0) return { failed: /^[0-9A-Z]{5}$/.test(lines[0]?.sqlstate) ? lines[0].sqlstate : 'XX000' };
  if (op === 'catalog') return { tables: lines };
  if (op === 'hasRows') return { hasRows: lines[0] > 0 };
  if (op === 'keys') return { keys: lines };
  if (mode === 'verbose') return { status: 'private-row-4815' };
  return lines[0];
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'shutdown') return process.exit(0);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, name: 'sample-seeder', methods: ['seed'] } });
  if (method !== 'seed') return send({ id, error: { code: -32601, message: 'Unknown method' } });
  if (mode === 'hang' && params.op === 'insert') return undefined;
  try {
    if (params.phase === 'build') return send({ id, result: { argv: ['tinydb', '--json', '-c', statements[params.op](params)] } });
    return send({ id, result: parse(params) });
  } catch {
    return send({ id, error: { code: -32000, message: 'The output is not a tinydb reply.' } });
  }
});
