// A check runner: the response passes when its body is JSON with `ok: true`. It is handed the
// status and the body, and answers pass or fail with a code. The first argument names a fault
// for the tests.
import { createInterface } from 'node:readline';

const [mode] = process.argv.slice(2);
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

function judge({ body }) {
  try {
    return JSON.parse(body).ok === true ? { passed: true } : { passed: false, code: 'CHECK_NOT_OK' };
  } catch {
    return { passed: false, code: 'CHECK_NOT_JSON' };
  }
}

const faults = {
  // Repeats the response body, which a result may never hold.
  leak: (params) => ({ passed: false, code: 'CHECK_NOT_OK', body: params.body }),
  wordy: (params) => ({ passed: false, code: params.body }),
  // Fails with a code that spells what the plug-in was sent.
  keys: (params) => ({ passed: false, code: 'CHECK_GOT_' + Object.keys(params).sort().join('_').toUpperCase() }),
};

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'shutdown') return process.exit(0);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, name: 'sample-check', methods: ['check'] } });
  if (method !== 'check') return send({ id, error: { code: -32601, message: 'Unknown method' } });
  if (mode === 'hang') return undefined;
  return send({ id, result: (faults[mode] ?? judge)(params) });
});
