import Ajv from 'ajv';
import schema from '../../schema/facts-v1alpha1.json' with { type: 'json' };

// Highest trust first. A higher tier wins when two sources disagree.
export const tiers = ['declared', 'configured', 'inferred', 'suggested'];
export const reviewTiers = ['inferred', 'suggested'];

// What each kind of fact is about (`subject`) and what it claims (`values`). Facts with the same
// kind and subject fields describe one thing. Only the value fields can disagree.
export const kinds = {
  workload: { subject: ['workload'], values: ['image', 'build', 'path', 'workdir'] },
  'start-command': { subject: ['workload'], values: ['command'] },
  'test-command': { subject: ['workload'], values: ['command'] },
  'build-command': { subject: ['workload'], values: ['command'] },
  'setup-command': { subject: ['workload', 'name'], values: ['command'] },
  port: { subject: ['workload', 'port', 'env'], values: [] },
  'runtime-version': { subject: ['runtime'], values: ['version'] },
  'service-need': { subject: ['service'], values: ['version', 'image'] },
  'environment-key': { subject: ['key', 'workload'], values: [] },
  'migration-job': { subject: ['job'], values: ['command'] },
  'seed-job': { subject: ['job'], values: ['command'] },
  'health-path': { subject: ['workload'], values: ['path'] },
  'package-manager': { subject: ['ecosystem'], values: ['manager', 'version'] },
  framework: { subject: ['framework'], values: [] },
  'compose-file': { subject: ['path'], values: [] },
};

const ajv = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictRequired: false });
export const isReport = ajv.compile(schema);
export const isFact = ajv.compile({ $ref: `${schema.$id}#/definitions/fact` });

const maxQuote = 120;

// Commands and quotes are shown to a reviewer. Inline assignments and URL credentials are the two
// places a secret is commonly written into them.
export function redact(text) {
  return String(text)
    .replace(/(?<![\w-])([A-Z_][A-Z0-9_]*)=(?:"[^"]*"|'[^']*'|\S+)/g, '$1=[redacted]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[redacted]@');
}

function clip(text) {
  const line = redact(text).replace(/\s+/g, ' ').trim();
  return line.length > maxQuote ? line.slice(0, maxQuote - 1) + '…' : line;
}

/** Builds one fact. The core adds the detector name, and the tier when the detector has only one. */
export function fact(kind, fields, file, line = 1, quote) {
  const values = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== ''));
  if (typeof values.command === 'string') values.command = redact(values.command).slice(0, 1024);
  return { kind, ...values, source: { file: file.path, line, ...(quote ? { quote: clip(quote) } : {}) } };
}

const fieldsOf = (item, names) => Object.fromEntries(names.filter((name) => name in item).map((name) => [name, item[name]]));
export const subjectOf = (item) => fieldsOf(item, kinds[item.kind].subject);
export const valuesOf = (item) => fieldsOf(item, kinds[item.kind].values);
export const evidenceOf = ({ detector, source }) => ({ detector, ...source });
