# sbx

Compile a plan for a disposable development instance from a directory’s runtime
files. The alpha can discover, validate, and explain plans. The name is provisional,
the npm package is private, and a license has yet to be chosen.
([#8](https://github.com/ryanhelms/sbx/issues/8))

With Node.js 24, install the locked dependencies locally and compile the fixtures.

```sh
npm ci --ignore-scripts
npm test
./bin/sbx.js inventory --tree test/fixtures/observatory
./bin/sbx.js plan --explain --tree test/fixtures/kiln
./bin/sbx.js validate --tree test/fixtures/sundial
./bin/sbx.js plan --explain --tree test/fixtures/sundial
```

## Discovery and planning

`--tree` selects the exact root and defaults to the current directory.
Use `--compose <file>` to choose one Compose file in the tree. Discovery rejects
ambiguous root files and automatic override stacking. Git metadata comes from the
primary or linked-worktree layout. An unavailable revision is reported as `null`.

The compiler reads `sandbox.yaml` from the selected tree when present.
`--config <file>` explicitly selects a YAML or JSON overlay. Relative command-line
paths for `--config` resolve against the tree. Paths declared inside the overlay
are tree-relative and checked again after symlink resolution. Use
`--profile <name>` to select a known profile. Workload and environment coverage
includes inactive and excluded workloads.

`validate` and `plan --explain` return versioned JSON with source locations,
workload dispositions, environment decisions, dependencies, replaced fields,
and capability requests. Literal environment values, input values, and
command arguments are redacted in both commands. `inventory` includes literal
values and unresolved expressions as written in Compose, so review its output
before sharing. Invalid input exits 2 and reports a stable error code on stderr.
`init` prints a draft overlay and any unresolved decisions. `init --write`
creates `sandbox.yaml` without overwriting an existing file.

## The default Compose plan

`compose-local` keeps conventional commands, ordered dependencies, numeric and
boolean settings, and literal DNS names of declared container dependencies. It
maps declared publications to assigned loopback ports, requests a run-owned
private network, and uses ephemeral named volumes. Explicit non-loopback
addresses, bind mounts, privileges, and other unsupported Compose attachments
produce errors. The plan leaves allocation and execution to later phases.

| Official image | Default recipe |
| --- | --- |
| `redis` | Use the image defaults. The recipe has no generated environment inputs. |
| `postgres` | Generate a 24-byte hex test password under `POSTGRES_PASSWORD` when Compose and the overlay leave the key undeclared. A declared source key still needs an environment decision. |

In the overlay-free [kiln fixture](test/fixtures/kiln/compose.yaml), the plan
classifies `kiln` and `glaze` as containers. `kiln` waits for `glaze` to be
healthy, maps target port 8090 to an assigned port on `127.0.0.1`, and keeps
`CACHE_HOST`, `BATCH_SIZE`, and `METRICS`. `glaze` uses the Redis recipe and
gets a run-owned `glaze-data` volume mounted at `/data`.

## Overlay decisions

The [sandbox/v1alpha1 JSON Schema](schema/sandbox-v1alpha1.json) defines the
accepted fields. The [sundial fixture](test/fixtures/sundial/sandbox.yaml) uses
`source: {kind: overlay}` and declares native workloads. Its plan keeps
`DISPLAY_MODE`, binds `PHASE` to a typed input, and binds `DIAL_PORT`
to the dial’s assigned host port. The compiler retains these references as
structured data until a run can resolve them.

Service IDs in `environment[].services` select exact rows. For a finite group,
use a named selector such as `{group: readers, workloads: [dial, dial-reader]}`.
Exact rules take precedence over named groups and defaults. A reviewed `match`
can cover future literal rows by type and declaration origin. Use explicit
decisions for arbitrary literals and unresolved expressions. For a source
expression such as `${SAMPLE_RATE:-4}`, `keep: {SAMPLE_RATE: {default: 4}}`
approves only the identical literal fallback.

To cover an `env_file`, add an entry under `services.<id>.envFiles` keyed by the
exact Compose path spelling. Use `{keys: [...]}` to declare all keys with
missing values, then bind, generate, or drop each effective row. Inline Compose
environment entries take precedence. Use `{replace: true}` to discard the
file’s contributions and supply any sandbox-only bindings through `addEnv`.
The compiler does not open these files, dotenv files, or shell environments.
