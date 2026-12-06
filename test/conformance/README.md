# Conformance suites

sbx has five ports. Each port has one suite here. A provider is ready when its suite passes.

| Port | Suite | Registry |
| --- | --- | --- |
| Runtime | `runtime.js` | `runtimeProviders` in `src/run/providers.js` |
| Source reader | `source.js` | `sourceReaders` in `src/sources/index.js` |
| Recipes | `recipes.js` | `recipeProviders` in `src/recipes/index.js` |
| Seeder | `seeder.js` | `seeders` in `src/seed/index.js` |
| Evidence | `evidence.js` | `evidenceSources` in `src/run/ownership.js` |

A suite is a function. It takes a name and a factory for your provider, and it registers
`node:test` tests. `test/conformance.test.js` calls every suite for the built-in providers. Add
your provider there, or call the suite from your own test file.

## Runtime

```js
import { runtimeConformance } from './conformance/runtime.js';

runtimeConformance('podman', {
  open: () => runtimeProviders.get('podman').open({ socket }),
  image: 'busybox:1.37',
  listener: { command: ['httpd', '-f', '-p', '8093'], port: 8093 },
  skip: process.env.SBX_TEST_PODMAN !== '1' && 'set SBX_TEST_PODMAN=1',
});
```

`open` returns a new opened runtime on the same engine each time. The suite opens several, as
separate commands would, and it closes each one. The image must already be local. With `listener`
the suite also connects to the published port. Pass `workloads: 'native'` for a process provider.

The suite asks for neutral resources only: a private network, a volume, and a workload with an
image, a command, mounts and loopback endpoints. It drives the engine through `plan` and `create`,
mostly by way of the run journal, so every object carries the run's marks. It
removes what it creates, also after a failed test.

An intent must be plain JSON, carry `engine`, `kind` and `name`, and be the same for the same
request. `create` must work from the journal's JSON copy, make one object per intent and refuse an
intent it did not plan. Pass `engineOptions` with options your engine accepts, and `unsafeOptions`
with one sample for each rule its schema keeps. The suite checks that an unknown option and every
unsafe sample are refused in `plan`, before a workload exists. Run it against the in-memory `FakeEngine` from
`fakes.js` first. Then run it against a real engine:

```sh
SBX_TEST_DOCKER=1 SBX_TEST_DOCKER_SOCKET=/var/run/docker.sock node --test test/conformance.test.js
```

A runtime that declares `find` is also tested on its lookup by ownership marks. An object created
just before a crash is then adopted from its intent's marks and removed, and objects outside the
journal stay. Without `find`, that object is reported and left in place.

## Source reader

```js
sourceConformance('procfile', {
  module: new URL('../src/sources/index.js', import.meta.url).href,
  load: (module) => module.sourceReaders.get('procfile'),
  valid: [{ name: 'two commands', files: { Procfile: 'web: node server.js\n' }, request: { kind: 'procfile' } }],
  malformed: [{ name: 'no command', files: { Procfile: 'web\n' }, request: { kind: 'procfile' }, code: 'INVALID_PROCFILE' }],
  escapes: [{ name: 'a symlink', outside: { 'p.txt': '' }, links: { Procfile: 'p.txt' }, request: { kind: 'procfile' } }],
});
```

The suite writes each tree to a temporary directory. `load` also runs in a child process that can
read only the tree and can start nothing, so it must use only its argument. List in `tripwires`
any file the source mentions and the reader must not open.

## Recipes

```js
recipeConformance('pack', {
  provider: recipeProviders.get('pack'),
  trees: [{ name: 'one pack', files: { 'packs/db.yaml': '...' }, count: 1 }],
  refused: [{ name: 'a stored value', files: { 'packs/db.yaml': '...' }, code: 'RECIPE_INVALID' }],
});
```

## Seeder

```js
seederConformance('mysql', { seeder: seeders.get('mysql'), dialect: mysqlDialect });
```

The suite owns the schema and a scripted `execute`. A dialect fixture holds only what differs:
how to tell the dialect's commands apart, how its client prints an answer, and how it quotes.
Copy `postgresDialect` in `seeder.js` and change those answers.

## Evidence

```js
evidenceConformance('freebsd', { source: evidenceSources.get('freebsd') });
```

The suite starts a real guarded listener, so it runs only on the platform the source reads.
