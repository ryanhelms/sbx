import { boolean, fields, invalid, isExpression, items, string, stringChoices } from './fields.js';

export function environment(node, workload) {
  if (!node) return [];
  let declarations;
  if (node.kind === 'sequence') {
    declarations = node.items.map((item) => {
      const text = string(item, 'Environment list entry');
      const equals = text.indexOf('=');
      const key = equals === -1 ? text : text.slice(0, equals);
      if (isExpression(key)) invalid(item, 'An environment key must be known during discovery.');
      return [key, { ...item, value: equals === -1 ? null : text.slice(equals + 1) }];
    });
  } else {
    declarations = fields(node, 'environment');
  }
  const keys = new Set();
  return Array.from(declarations, ([key, entry]) => {
    if (!key || /[=\x00-\x1f]/.test(key) || keys.has(key)) {
      invalid(entry, 'Environment keys must be nonempty and unique.');
    }
    keys.add(key);
    if (entry.kind !== 'scalar' || (typeof entry.value === 'string' && entry.value.includes('\0'))) {
      invalid(entry, 'Environment values must be scalar data.');
    }
    const value = entry.value;
    const kind = value === null ? 'missing' : isExpression(value) ? 'expression' : 'literal';
    const origin = entry.via.length ? { kind: 'inherited', via: entry.via } : { kind: 'declared' };
    const location = entry.keyLocation ?? entry.location;
    return { workload, key, kind, ...(kind === 'missing' ? {} : { value }), location, origin };
  });
}

export function environmentFiles(node) {
  if (!node) return [];
  return (node.kind === 'sequence' ? items(node, 'env_file') : [node]).map((entry) => {
    const result = { required: true, coverage: 'unresolved', location: entry.location };
    if (entry.kind === 'scalar') return { ...result, path: string(entry, 'env_file path') };
    const spec = fields(entry, 'env_file', ['path', 'required', 'format']);
    if (!spec.has('path')) invalid(entry, 'An env_file mapping needs a path.');
    result.path = string(spec.get('path'), 'env_file path');
    result.required = boolean(spec.get('required'), 'env_file required', true);
    if (spec.has('format')) result.format = stringChoices(spec.get('format'), 'env_file format', ['raw']);
    return result;
  });
}
