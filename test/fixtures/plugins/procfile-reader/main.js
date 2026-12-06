// The reader from the plug-in guide in the README: one workload per Procfile row.
import { createInterface } from 'node:readline';
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: 1, name: 'procfile-reader', methods: ['read'] } });
  }
  if (method === 'read') {
    const workloads = params.files.Procfile.split('\n').filter(Boolean).map((row, i) => {
      const [name, ...rest] = row.split(':');
      return { id: name.trim(), role: 'service', argv: rest.join(':').trim().split(/\s+/),
        location: { file: 'Procfile', line: i + 1 } };
    });
    return send({ id, result: { workloads } });
  }
  send({ id, error: { code: -32601, message: 'Unknown method' } });
});
