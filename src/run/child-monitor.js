import { fork } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const guardPath = fileURLToPath(new URL('./child-guard.js', import.meta.url));
let guard;
let stopping = false;
function send(message) {
  if (process.connected) process.send(message, () => {});
}
function stop() {
  if (stopping) return;
  stopping = true;
  if (!guard) {
    if (process.connected) process.disconnect();
    return;
  }
  if (guard.connected) guard.send({ stop: true }, (error) => {
    if (error && guard.exitCode === null && guard.signalCode === null) guard.kill('SIGTERM');
  });
}

if (process.send) {
  process.on('SIGTERM', stop);
  process.on('disconnect', stop);
  process.on('message', ({ stop: requested, receipt, token, ...config }) => {
    if (requested) return stop();
    if (stopping || guard) return;
    guard = fork(guardPath, [], {
      detached: true, env: {}, execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    let draining = false;
    guard.on('message', (message) => {
      if (message.draining) draining = true;
      else if (message.pid) send({ pid: message.pid, guard: guard.pid });
      else send(message);
    });
    guard.on('error', () => send({ spawnFailed: true }));
    guard.once('close', (_code, signal) => {
      try {
        if (draining && signal === 'SIGKILL') {
          // The guard signaled its own group and the monitor observed its exit
          // through the original child handle, even if the CLI is already gone.
          writeFileSync(receipt, process.pid + ' ' + token, { flag: 'wx', mode: 0o600, flush: true });
          chmodSync(receipt, 0o600);
        } else if (guard.pid) process.exitCode = 1;
      } catch {
        process.exitCode = 1;
      }
      if (process.connected) process.disconnect();
    });
    if (guard.pid) guard.send(config, (error) => { if (error) stop(); });
  });
}
