import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';

/**
 * Runs `effect` with process starts and network use turned into errors, and returns what it tried.
 * Use it for code that must reach the outside only through a function it was given.
 */
export async function withTripwires(effect) {
  const touched = [];
  const trip = (name) => function tripwire() {
    touched.push(name);
    throw new Error(`Tripwire: ${name} is not allowed here.`);
  };
  const patches = [
    [net.Socket.prototype, 'connect'], [net.Server.prototype, 'listen'], [tls, 'connect'], [dgram, 'createSocket'],
    [globalThis, 'fetch'],
    ...['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'].map((name) => [childProcess, name]),
  ].map(([owner, name]) => [owner, name, owner[name]]);
  for (const [owner, name] of patches) owner[name] = trip(name);
  syncBuiltinESMExports();
  try {
    await effect();
  } finally {
    for (const [owner, name, original] of patches) owner[name] = original;
    syncBuiltinESMExports();
  }
  return touched;
}
