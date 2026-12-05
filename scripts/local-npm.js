import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';

export function localEnv(base) {
  return {
    HOME: base,
    TMPDIR: base,
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
  };
}

export async function localNpm(base, prefix) {
  await mkdir(base, { mode: 0o700 });
  await mkdir(prefix, { mode: 0o700, recursive: true });
  const env = {
    ...localEnv(base),
    npm_config_cache: join(base, 'cache'),
    npm_config_userconfig: join(base, 'user.npmrc'),
    npm_config_globalconfig: join(base, 'global.npmrc'),
    npm_config_registry: 'https://registry.invalid/',
    npm_config_update_notifier: 'false',
  };
  return (args, cwd) => spawnSync('npm', [
    ...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--global=false', '--prefix', prefix,
  ], { cwd, env, encoding: 'utf8', timeout: 30_000 });
}
