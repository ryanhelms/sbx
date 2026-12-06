// A container runtime that keeps its objects in one JSON file, so that it answers the same from
// every process. Arguments: a fault name for the tests, then the path of the state file.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode, file] = process.argv.slice(2);
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const load = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { objects: {}, port: 20_000 });
const save = (state) => writeFileSync(file, JSON.stringify(state));
const carries = (labels, marks) => Object.entries(marks).every(([key, value]) => labels[key] === value);
const refuse = (message) => { throw new Error(message); };

const methods = {
  identify: () => ({ identity: mode === 'anonymous' ? 'another-engine:one' : 'sample-runtime:engine-one' }),
  image: ({ reference }) => ({ id: 'sha256:' + createHash('sha256').update(reference).digest('hex'), volumes: [] }),
  // The intent is the request itself, as data. Run values are listed so the journal keeps digests.
  plan: ({ requests }) => ({
    intents: requests.map((request) => ({
      engine: 'sample-runtime', ...request, ...(mode === 'replan' && { name: request.name + '-other' }),
      sealed: ['argv', 'entrypoint', 'env', 'health'],
    })),
  }),
  create({ intent: { kind, name, marks, network, mounts, endpoints } }) {
    if (mode === 'hang') return undefined;
    if (mode === 'die') process.exit(7);
    const state = load();
    if (kind === 'workload') {
      // A workload joins only objects named by exact ID. That rules out host networking and host paths.
      const joined = [['network', network?.id], ...(mounts ?? []).map(({ volume }) => ['volume', volume])];
      if (joined.some(([wanted, id]) => state.objects[id]?.kind !== wanted)) refuse('A workload joins only objects named by exact ID.');
    }
    const id = randomBytes(32).toString('hex');
    const labels = mode === 'foreign' ? { owner: 'someone-else' } : marks;
    state.objects[id] = { kind: kind === 'workload' ? 'container' : kind, id, name, labels, endpoints };
    save(state);
    return { id };
  },
  inspect({ kind, id }) {
    const item = load().objects[id];
    if (item?.kind !== kind) return { object: null };
    const { labels, running = false } = item;
    return { object: { id, labels, ...(kind === 'container' && { running, active: running }) } };
  },
  find({ kind, marks }) {
    const all = Object.values(load().objects).filter((item) => item.kind === kind);
    return { objects: all.filter(({ labels }) => mode === 'unmarked-find' || carries(labels, marks)).map(({ id, labels }) => ({ id, labels })) };
  },
  start({ id }) {
    const state = load();
    const item = state.objects[id];
    if (!item.running) {
      const host = mode === 'wildcard' ? '0.0.0.0' : '127.0.0.1';
      item.ports = (item.endpoints ?? []).map(({ target, protocol }) => ({ target, protocol, host, port: state.port++ }));
      item.running = true;
      save(state);
    }
    return { ports: item.ports };
  },
  state: ({ id }) => ({ running: Boolean(load().objects[id]?.running), exitCode: 0 }),
  exec({ argv: [command, ...rest] }) {
    if (command === 'echo') return { stdout: rest.join(' ') + '\n', stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: command === 'true' ? 0 : 127 };
  },
  logs: () => ({ text: '' }),
  remove({ id }) {
    const state = load();
    delete state.objects[id];
    save(state);
    return {};
  },
};

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'shutdown') return process.exit(0);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, name: 'sample-runtime', methods: Object.keys(methods) } });
  if (!Object.hasOwn(methods, method)) return send({ id, error: { code: -32601, message: 'Unknown method' } });
  try {
    const result = methods[method](params);
    return result === undefined ? undefined : send({ id, result });
  } catch (error) {
    return send({ id, error: { code: -32000, message: error.message } });
  }
});
