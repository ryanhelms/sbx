import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readText } from '../files.js';
import { defaultPluginStore } from '../stores.js';
import { fail } from './errors.js';
import { readManifest, startCommand } from './manifest.js';
import { ports } from './protocol.js';
import { copyTree, hashTree } from './tree.js';

export const storeVersion = 1;
const namePattern = /^[a-z][a-z0-9-]{0,31}$/;
const recordPath = (store, name) => join(store, `${name}.json`);
const absent = (error) => ['ENOENT', 'ENOTDIR'].includes(error.code);
const exists = (path) => lstat(path).then(() => true, (error) => {
  if (absent(error)) return false;
  throw error;
});

// The store is `<store>/<name>/`, a private copy of the plug-in, next to `<store>/<name>.json`,
// its install record. The record sits outside the directory so that the hash covers every file in
// it. Returns the canonical store path, or null when the store does not exist yet.
export async function openPluginStore(path = defaultPluginStore(), { create = false } = {}) {
  const requested = resolve(path);
  if (create) await mkdir(requested, { recursive: true, mode: 0o700 });
  let store;
  let info;
  try {
    store = await realpath(requested);
    info = await stat(store);
  } catch (error) {
    if (!absent(error)) throw error;
    return null;
  }
  // Whoever can write here chooses code that sbx starts.
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) {
    fail('PLUGIN_STORE', 'The plug-in store must be a directory that only the operator can write.');
  }
  return store;
}

function checkName(name) {
  if (!namePattern.test(name ?? '')) fail('INVALID_ARGUMENT', 'A plug-in name has lowercase letters, digits and hyphens.');
}

async function readRecord(store, name) {
  let record;
  try {
    record = JSON.parse(await readText(recordPath(store, name), 64 * 1024));
  } catch (error) {
    if (absent(error)) return null;
    if (!(error instanceof SyntaxError) && !['ELOOP', 'FILE_LIMIT', 'INVALID_FILE'].includes(error.code)) throw error;
  }
  if (record?.version !== storeVersion || record.name !== name || !Object.hasOwn(ports, record.kind) ||
      typeof record.pluginVersion !== 'string' || !/^[0-9a-f]{64}$/.test(record.sha256 ?? '')) {
    fail('PLUGIN_STORE', `The install record of the plug-in "${name}" is invalid. Remove the plug-in and add it again.`);
  }
  return record;
}

const describe = (store, { name, kind, pluginVersion, sha256, source }) =>
  ({ name, kind, version: pluginVersion, sha256, source, directory: join(store, name) });

/** The installed plug-in a start is checked against: `{ name, kind, version, sha256, directory }`. */
export async function installedPlugin(storePath, name, location) {
  const store = await openPluginStore(storePath);
  const record = store && namePattern.test(name ?? '') ? await readRecord(store, name) : null;
  if (!record) {
    // A repo can ask for a plug-in by name. Only the machine can install one.
    fail('PLUGIN_NOT_INSTALLED', `No plug-in named "${name}" is installed on this machine. Review it, then run plugin add.`,
      { location });
  }
  return describe(store, record);
}

export async function listPlugins(storePath) {
  const store = await openPluginStore(storePath);
  const plugins = [];
  for (const entry of store ? (await readdir(store)).sort() : []) {
    const name = entry.endsWith('.json') ? entry.slice(0, -5) : '';
    if (namePattern.test(name)) plugins.push(describe(store, await readRecord(store, name)));
  }
  return plugins;
}

export async function addPlugin(storePath, directory) {
  let source;
  try {
    source = await realpath(resolve(directory));
  } catch (error) {
    if (!absent(error)) throw error;
    fail('PLUGIN_INVALID', 'The plug-in directory does not exist.');
  }
  const tree = await hashTree(source);
  const manifest = await readManifest(source);
  const { name, kind, version } = manifest;
  if (!Object.hasOwn(ports, kind)) fail('PLUGIN_UNSUPPORTED', `This sbx cannot host a ${kind} plug-in yet.`);
  startCommand(source, manifest, tree.files.map((file) => file.name));

  const store = await openPluginStore(storePath, { create: true });
  const target = join(store, name);
  if (await exists(recordPath(store, name)) || await exists(target)) {
    fail('PLUGIN_EXISTS', `A plug-in named "${name}" is already installed. Remove it first.`);
  }
  const pending = join(store, `.pending-${randomUUID()}`);
  try {
    await mkdir(pending, { mode: 0o700 });
    await copyTree(source, tree, join(pending, name));
    const copy = await hashTree(join(pending, name));
    if (copy.sha256 !== tree.sha256) fail('PLUGIN_CHANGED', 'The plug-in directory changed while it was copied.');
    const record = { version: storeVersion, name, kind, pluginVersion: version, sha256: tree.sha256, source };
    const file = await open(join(pending, 'record.json'), 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(record, null, 2) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    // The record lands last, so a plug-in is installed only when its files are in place.
    await rename(join(pending, name), target);
    await rename(join(pending, 'record.json'), recordPath(store, name));
    return describe(store, record);
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}

export async function removePlugin(storePath, name) {
  checkName(name);
  const store = await openPluginStore(storePath);
  if (!store || !(await exists(recordPath(store, name)) || await exists(join(store, name)))) {
    fail('PLUGIN_NOT_INSTALLED', `No plug-in named "${name}" is installed on this machine.`);
  }
  // Removal goes by name inside the store only. The record goes first, so a half-removed plug-in is not listed.
  await rm(recordPath(store, name), { force: true });
  await rm(join(store, name), { recursive: true, force: true });
  return { name };
}
