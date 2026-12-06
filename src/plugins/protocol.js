import Ajv from 'ajv';
import schema from '../../schema/plugin-protocol-v1.json' with { type: 'json' };

const ajv = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictRequired: false, strictTypes: false });
ajv.addSchema(schema);
const definition = (name) => ajv.getSchema(`${schema.$id}#/definitions/${name}`);

export const validResponse = definition('response');
export const validInitialize = definition('initialize');

// One method of a port: the schema its reply must match and the schema of the params the core sends.
// An optional method is called only when the plug-in offers it.
const method = (name, optional) => [name, Object.freeze({
  validate: definition(name), request: definition(name + 'Request'), ...(optional && { optional }),
})];
const row = (port, required, optional = []) => Object.freeze({
  port,
  methods: Object.freeze(Object.fromEntries([...required.map((name) => method(name)), ...optional.map((name) => method(name, true))])),
});

// One row per plug-in kind: the port it fills and the methods the core calls. Opening another port
// to plug-ins means adding its schemas to schema/plugin-protocol-v1.json and its row here.
export const ports = Object.freeze({
  reader: row('source reader', ['read']),
  'recipe-pack': row('recipe', ['recipes']),
  runtime: row('runtime', ['identify', 'plan', 'create', 'inspect', 'remove'], ['image', 'start', 'state', 'exec', 'logs', 'find']),
  seeder: row('seeder', ['seed']),
  evidence: row('evidence', ['listeners']),
  check: row('check', ['check']),
  image: row('image source', ['resolve'], ['build']),
});
