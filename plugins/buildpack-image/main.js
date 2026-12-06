// plugins/buildpack-image/main.js
// An image source that builds an app image with no Dockerfile. It wraps a builder CLI that the
// machine configured: Cloud Native Buildpacks `pack`, or Railpack. It never chooses a program itself.
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const refuse = (message) => { throw new Error(message); };

// Runs one configured program: no shell, a small environment, bounded output and a time limit.
function run(program, args, { dockerHost, buildkitHost, timeoutSeconds = 900 }) {
  if (typeof program !== 'string' || !isAbsolute(program)) refuse('Set an absolute program path in machine settings.');
  return new Promise((resolve, reject) => {
    const env = {
      PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      ...(dockerHost && { DOCKER_HOST: String(dockerHost) }), ...(buildkitHost && { BUILDKIT_HOST: String(buildkitHost) }),
    };
    const child = spawn(program, args, { env, shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), Number(timeoutSeconds) * 1000);
    child.stdout.on('data', (chunk) => { if (out.length < 65536) out += chunk; });
    child.once('error', () => reject(new Error('The program could not be started.')));
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`The program ended with exit code ${code}.`));
    });
  });
}

// The engine's own ID for a reference, read with the configured docker CLI. Nothing is pulled.
async function imageId(reference, settings) {
  if (!settings.docker) refuse('Set `docker` to the absolute path of the docker CLI in machine settings.');
  const id = await run(settings.docker, ['image', 'inspect', '--format', '{{.Id}}', reference], settings);
  return /^sha256:[a-f0-9]{64}$/.test(id) ? { id } : refuse('The engine did not report an image ID.');
}

// The argv of each builder. Neither was run for real when this was written: see the README.
const builders = {
  // pack build <image> --path <directory> [--builder <builder image>]
  pack: (reference, directory, { packBuilder }) =>
    ['build', reference, '--path', directory, '--pull-policy', 'if-not-present',
      ...(packBuilder ? ['--builder', String(packBuilder)] : [])],
  // railpack build [options] DIRECTORY, as https://railpack.com/reference/cli gives it.
  railpack: (reference, directory) => ['build', '--name', reference, directory],
};

async function build({ reference, context, settings }) {
  const kind = settings.kind ?? 'pack';
  if (!Object.hasOwn(builders, kind)) refuse('`kind` is pack or railpack.');
  if (!settings.builder) refuse('Set `builder` to the absolute path of the builder CLI in machine settings.');
  if (reference.startsWith('-')) refuse('The image reference is not a name.');
  await run(settings.builder, builders[kind](reference, context.directory, settings), settings);
  return imageId(reference, settings);
}

const methods = { resolve: ({ reference, settings }) => imageId(reference, settings), build };

createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'shutdown') return process.exit(0);
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: 1, name: 'buildpack-image', methods: Object.keys(methods) } });
  }
  if (!Object.hasOwn(methods, method)) return send({ id, error: { code: -32601, message: 'Unknown method' } });
  try {
    return send({ id, result: await methods[method](params) });
  } catch (error) {
    return send({ id, error: { code: -32000, message: error.message } });
  }
});
