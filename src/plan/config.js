import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import Ajv from 'ajv';
import schema from '../../schema/sandbox-v1alpha1.json' with { type: 'json' };
import { decodeYaml } from '../compose/yaml.js';
import { DiscoveryError } from '../errors.js';
import { confinedPath, isWithin, readText } from '../files.js';

export const apiVersion = schema.properties.apiVersion.const;
export const defaultConfig = 'sandbox.yaml';
const validate = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictRequired: false, strictTypes: false }).compile(schema);

export function fail(code, message, location) {
  throw new DiscoveryError(code, message, location);
}

export const entries = (value) => Object.entries(value ?? {});
export const own = (object, key) => Object.hasOwn(object ?? {}, key) ? object[key] : undefined;

function toData(node) {
  if (node.kind === 'mapping') return Object.fromEntries(Array.from(node.entries, ([key, value]) => [key, toData(value)]));
  if (node.kind === 'sequence') return node.items.map(toData);
  return node.value;
}

function nodeAt(node, path) {
  for (const key of path) {
    const next = node?.entries?.get(String(key)) ?? node?.items?.[Number(key)];
    if (!next) break;
    node = next;
  }
  return node;
}

function pointer(path) {
  return path.split('/').slice(1).map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'));
}

function schemaLocation(document) {
  const errors = validate.errors.filter(({ keyword }) => !['if', 'oneOf', 'anyOf', 'propertyNames'].includes(keyword));
  const candidates = errors.map(({ keyword, instancePath, params }) => ({
    path: pointer(instancePath),
    property: keyword === 'additionalProperties' ? params.additionalProperty : params.propertyName,
  }));
  candidates.sort((a, b) => (b.path.length + Number(b.property !== undefined)) -
    (a.path.length + Number(a.property !== undefined)));
  const best = candidates[0];
  if (!best) return document.location;
  const node = nodeAt(document, best.property === undefined ? best.path : [...best.path, best.property]);
  return node.keyLocation ?? node.location;
}

export async function readOverlay(root, requested) {
  const candidate = resolve(root, requested ?? defaultConfig);
  const file = isWithin(root, candidate) ? relative(root, candidate) : candidate;
  const fallback = { file, line: 1, column: 1 };
  if (requested === undefined) {
    try {
      await lstat(candidate);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { data: {}, file: null, at: () => fallback };
    }
  }
  let path;
  if (requested === undefined) {
    path = await confinedPath(root, candidate, 'file', fallback);
  } else {
    try {
      path = await realpath(candidate);
    } catch (error) {
      if (!['ENOTDIR', 'ENOENT'].includes(error.code)) throw error;
      fail('PATH_NOT_FOUND', 'The selected overlay file does not exist.', fallback);
    }
  }
  if ([candidate, path].some((name) => /^\.env(?:\.|$)/i.test(basename(name)))) {
    fail('INVALID_OVERLAY', 'Use a YAML or JSON overlay file.', fallback);
  }
  const document = decodeYaml(await readText(path, 512 * 1024, fallback), file, { redactErrors: true });
  const data = toData(document);
  const at = (...keys) => {
    const node = nodeAt(document, keys);
    return node.keyLocation ?? node.location;
  };
  if (own(data, 'apiVersion') !== undefined && own(data, 'apiVersion') !== apiVersion) {
    fail('UNSUPPORTED_VERSION', 'This overlay API version is unsupported.', at('apiVersion'));
  }
  if (!validate(data)) fail('INVALID_OVERLAY', 'The overlay does not match the sandbox/v1alpha1 schema.', schemaLocation(document));
  return { data, file, at, node: (...keys) => nodeAt(document, keys) };
}

export async function projectPath(root, path, type, location, { future = false } = {}) {
  if (isAbsolute(path) || /[\x00-\x1f\\$]|^[\w+.-]+:/.test(path)) {
    fail('INVALID_PATH', 'Use a literal path relative to the selected tree.', location);
  }
  const candidate = resolve(root, path);
  if (!future) return relative(root, await confinedPath(root, candidate, type, location)) || '.';
  if (!isWithin(root, candidate)) fail('PATH_OUTSIDE_TREE', 'The path must be inside the selected tree.', location);
  // Build paths may be absent. Check the existing prefix and reject dangling links.
  let existing = root;
  const remainder = relative(root, candidate);
  if (!remainder) return relative(root, await confinedPath(root, root, type, location)) || '.';
  const parts = remainder.split(sep);
  for (const [index, part] of parts.entries()) {
    const next = resolve(existing, part);
    try {
      await lstat(next);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return relative(root, resolve(existing, ...parts.slice(index))) || '.';
    }
    existing = await confinedPath(root, next, index === parts.length - 1 ? type : 'directory', location);
  }
  return relative(root, existing) || '.';
}
