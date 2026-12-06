// A stand-in for kubectl. A test copies this file behind a `#!node` line, with STATE_FILE replaced by the
// path of a JSON file. Each call is appended to `calls` there with its argv, stdin and environment. The file
// also holds the objects of a very small API server, the kubeconfig view, and faults a test can set:
// `hang: <verb>` never answers that verb, and `swapBeforeDelete: true` replaces an object just before its delete.
const { randomUUID } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:net');

const file = 'STATE_FILE';
const state = JSON.parse(readFileSync(file, 'utf8'));
const save = () => writeFileSync(file, JSON.stringify(state));
const argv = process.argv.slice(2);
const flags = argv.filter((arg) => /^--(kubeconfig|context|request-timeout|cache-dir|server)=/.test(arg));
const [verb, ...rest] = argv.slice(flags.length);
const stdin = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
state.calls.push({ argv, verb, stdin, env: { ...process.env } });
save();

const reply = (value) => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
function fail(reason, message) {
  process.stderr.write(reason ? `Error from server (${reason}): ${message}\n` : `error: ${message}\n`);
  process.exit(1);
}
const running = (pod) => {
  pod.status = { phase: 'Running', containerStatuses: [{ name: 'workload', ready: true, state: { running: {} } }] };
};

function raw() {
  const [path, query = ''] = rest[rest.indexOf('--raw') + 1].split('?');
  const body = stdin ? JSON.parse(stdin) : undefined;
  const selector = Object.fromEntries(decodeURIComponent(query.replace('labelSelector=', '')).split(',').filter(Boolean)
    .map((pair) => pair.split('=')));
  const matches = (object) => Object.entries(selector).every(([key, value]) => object.metadata.labels?.[key] === value);
  if (verb === 'get') {
    if (path === '/api/v1/namespaces/kube-system') return reply({ metadata: { name: 'kube-system', uid: state.clusterUid } });
    if (path === '/api/v1/nodes') return reply({ items: state.nodes });
    const all = /^\/api\/v1\/(pods|persistentvolumeclaims)$/.exec(path)?.[1];
    if (all) {
      return reply({ items: Object.entries(state.objects).filter(([key]) => key.includes(`/${all}/`)).map(([, object]) => object)
        .filter(matches) });
    }
    if (path === '/api/v1/namespaces') {
      return reply({ items: Object.entries(state.objects).filter(([key]) => /^\/api\/v1\/namespaces\/[^/]+$/.test(key))
        .map(([, object]) => object).filter(matches) });
    }
    return state.objects[path] ? reply(state.objects[path]) : fail('NotFound', `"${path}" not found`);
  }
  if (verb === 'create') {
    const key = `${path}/${body.metadata.name}`;
    const parent = /^(\/api\/v1\/namespaces\/[^/]+)\//.exec(path)?.[1] ?? /^\/apis\/[^/]+\/v1(\/namespaces\/[^/]+)\//.exec(path)?.[1];
    if (parent && !state.objects[parent.startsWith('/api') ? parent : '/api/v1' + parent]) fail('NotFound', 'namespace not found');
    if (state.objects[key]) fail('AlreadyExists', `"${body.metadata.name}" already exists`);
    state.objects[key] = { ...body, metadata: { ...body.metadata, uid: randomUUID(), resourceVersion: '1' } };
    save();
    return reply(state.objects[key]);
  }
  const current = state.objects[path];
  if (!current) fail('NotFound', `"${path}" not found`);
  if (verb === 'replace') {
    if (body.metadata.uid !== current.metadata.uid) fail('Conflict', 'Precondition failed: UID in precondition');
    state.objects[path] = body;
    if (!body.spec.schedulingGates?.length) running(body);
    save();
    return reply(body);
  }
  if (verb === 'delete') {
    if (state.swapBeforeDelete) current.metadata.uid = randomUUID();
    if (body?.preconditions?.uid !== current.metadata.uid) {
      save();
      fail('Conflict', `Precondition failed: UID in precondition: ${body?.preconditions?.uid}, UID in object meta: ${current.metadata.uid}`);
    }
    const inside = path.replace('/api/v1', '') + '/';
    for (const key of Object.keys(state.objects)) {
      if (key === path || key.startsWith(path + '/') || (/^\/api\/v1\/namespaces\/[^/]+$/.test(path) && key.includes(inside))) {
        delete state.objects[key];
      }
    }
    save();
    return reply(current);
  }
  return fail(undefined, 'unknown raw verb');
}

if (state.hang === verb) {
  setInterval(() => {}, 1000);
} else if (verb === 'config') {
  reply(state.config);
} else if (rest.includes('--raw')) {
  raw();
} else if (verb === 'exec') {
  const command = rest.slice(rest.indexOf('--') + 1);
  if (command[0] === 'echo') reply(command.slice(1).join(' ') + '\n');
  else if (command[0] !== 'true') {
    process.stderr.write('oops\ncommand terminated with exit code 7\n');
    process.exit(7);
  }
} else if (verb === 'logs') {
  reply('2026-01-01T00:00:00Z lamp lit\n');
} else if (verb === 'port-forward') {
  const [local] = rest.at(-1).split(':');
  const address = rest[rest.indexOf('--address') + 1];
  createServer((socket) => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok'))
    .listen(Number(local), address);
} else {
  fail(undefined, `unknown command "${verb}"`);
}
