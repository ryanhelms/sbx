import { closeSync, constants, fchmodSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import { DiscoveryError } from '../errors.js';
import { RunError } from './errors.js';
import { openRunStore, runVersion, scopedTree } from './store.js';

const limit = 128 * 1024;
const truncation = Buffer.from('\n[log limit reached]\n');

export function openRunLog(path) {
  const fd = openSync(path, 'wx', 0o600);
  fchmodSync(fd, 0o600);
  let written = 0;
  return {
    get full() { return written >= limit; },
    append(chunk) {
      if (written >= limit || chunk.length === 0) return;
      const available = limit - truncation.length - written;
      try {
        if (chunk.length > available) {
          if (available) written += writeSync(fd, chunk.subarray(0, available));
          writeSync(fd, truncation);
          written = limit;
        } else written += writeSync(fd, chunk);
      } catch {
        // A log write failure must not interrupt pipe draining or cleanup.
        written = limit;
      }
    },
    close: () => closeSync(fd),
  };
}

export async function readRunLog({ store: path, tree: input, id }) {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const record = await store.read(id);
  if (record.tree !== tree) throw new DiscoveryError('RUN_TREE_MISMATCH', 'The run belongs to a different tree.');
  let fd;
  try {
    fd = openSync(store.logPath(id), constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) {
      throw new RunError('RUN_LOG_INVALID', 'The run log is not a private regular file.');
    }
    const data = Buffer.alloc(limit);
    const length = readSync(fd, data);
    return { version: runVersion, id, text: data.toString('utf8', 0, length), truncated: length === limit };
  } catch (error) {
    if (error.code === 'ENOENT') throw new RunError('RUN_LOG_UNAVAILABLE', 'No log was recorded for this run.');
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
