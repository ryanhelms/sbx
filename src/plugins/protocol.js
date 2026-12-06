import Ajv from 'ajv';
import schema from '../../schema/plugin-protocol-v1.json' with { type: 'json' };

const ajv = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictRequired: false, strictTypes: false });
ajv.addSchema(schema);
const definition = (name) => ajv.getSchema(`${schema.$id}#/definitions/${name}`);

export const validResponse = definition('response');
export const validInitialize = definition('initialize');

// One row per plug-in kind: the port it fills and, for each method the core calls, the schema its
// reply must match and an optional timeout in milliseconds. Opening another port to plug-ins means
// adding its reply schemas to schema/plugin-protocol-v1.json and its row here.
export const ports = Object.freeze({
  reader: Object.freeze({
    port: 'source reader', methods: Object.freeze({ read: Object.freeze({ validate: definition('read') }) }),
  }),
});
