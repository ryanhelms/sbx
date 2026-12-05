# sbx

Compile a plan for a disposable development instance from a directory’s runtime
files. The alpha can discover, validate, explain, approve, run and reconcile
journaled instances. The name is provisional,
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
produce errors. The container supervisor allocates resources for supported plans
after approval.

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

## Approving a checkout family

Use an operator-controlled installation of `sbx` and an absolute grant directory
owned by your account with mode 0700. Place both outside the primary checkout
and any linked-worktree roots you approve. The grant directory holds private
machine policy.

```sh
mkdir -m 700 "$grant_dir"
sbx trust review --tree "$checkout" --grant-store "$grant_dir" \
  --linked-root "$worktree_parent" --exec-dir "$tool_bin"
sbx trust enroll --tree "$checkout" --grant-store "$grant_dir" \
  --linked-root "$worktree_parent" --exec-dir "$tool_bin"
sbx trust check --tree "$checkout" --grant-store "$grant_dir" --json
sbx trust revoke --tree "$checkout" --grant-store "$grant_dir"
```

Inspect the capability summary and the selected manifest and profile before
entering the review ID at the enrollment prompt. Enrollment recompiles the plan
and requires the current review ID. Repeating enrollment replaces the grant for
that family with the newly reviewed scope. Revocation asks for confirmation and
works even if the manifest has become invalid.

Omit `--linked-root` for a plain directory or a Git enrollment limited to the
primary checkout. Repeat it to allow multiple roots. A linked worktree must be
registered in the same Git common directory and land under one of those roots,
including worktrees created after enrollment. A plain-directory grant covers its
canonical directory identity.

`--exec-dir` identifies trusted directories to search for host executables,
in the order supplied. Supply it for native services, jobs, host argv probes
and checks, or certificate providers. Pass checkout scripts as arguments to a
pinned host interpreter. The grant pins the resolved executable path, file
identity, and SHA-256. It also records the launcher identity and the Node path
and version. Routine edits to checkout files can use the existing grant.
Changes to reviewed capabilities such as images, mounts, command arguments,
typed input values, or writable paths require review when they leave its scope.
Image scope uses exact reference strings. Use a digest reference when approval
must select immutable image content.

In CI, trusted setup supplies the installation and grant directory outside the
tested checkout. Run `trust check` without a terminal for versioned JSON and a
stable denial code on stderr. Success exits 0 and an approval denial exits 2.
Grants are tied to the machine’s store and checkout identities, so provision
them where the checks will run. `trust check` performs preflight only. The
execution layer must check again immediately before effects.

Native code runs with the current user's authority. Code or an agent with
unrestricted access under that user can bypass approval by modifying the
installation or policy or invoking tooling directly. Enforcing approval
against hostile code requires a separate principal or VM that controls the
launcher, policy, and engine.

## Run journals and cleanup

Use an existing operator-owned run directory with mode 0700, outside the checkout
and separate from the grant store. The supervisor records the store, run,
lifetime and resource identities before starting workloads. Each mutation locks
one run. The journal survives process exit and retains a record of successful
cleanup. Once a run has been allocated, use its opaque ID for teardown.

Run `up` in the foreground. It prints a versioned JSON result after startup,
with the run ID, revision, status, workload endpoints and log path, then keeps
supervising the run. Use a second terminal to read status and logs or request
shutdown. Ctrl-C, an elapsed TTL, or an enabled tree-disappearance policy also
drains the run.

```sh
sbx up --tree "$checkout" --run-store "$run_store" --grant-store "$grant_dir"
sbx ls --tree "$checkout" --run-store "$run_store"
sbx logs "$run_id" --tree "$checkout" --run-store "$run_store"
sbx down "$run_id" --tree "$checkout" --run-store "$run_store" --docker-socket "$socket"
sbx gc --tree "$checkout" --run-store "$run_store" --docker-socket "$socket"
sbx gc --apply --tree "$checkout" --run-store "$run_store" --docker-socket "$socket"
```

`ls --all` lists the selected store. Status becomes `unknown` when the latest
readiness evidence expires. Logs capture bounded native output and recent
container output when the engine logging driver supports reading it.
`down` and `gc` read the journal directly, so they also work after an overlay
edit or grant revocation. Use the recorded canonical tree path if the tree has
vanished. GC previews eligible runs by default and rechecks eligibility under
the run lock for `--apply`. Unreachable engines leave cleanup pending. A create
that Docker refuses with a client error is dropped from the journal. If no reply
reached the journal, or the engine failed, the object may exist: cleanup reports
the intent on every pass and leaves that object alone. Container and network cleanup use full
Docker IDs. Docker uses `Name` as the local volume key. The supervisor allocates
an opaque key and verifies the returned key, creation time and ownership labels
before removal. Docker exposes inspection and deletion as separate operations.
[Docker Engine API](https://docs.docker.com/reference/api/engine/version/v1.48/)

For container workloads, pass the local Docker Unix socket to `up` and cleanup.
The runtime uses preloaded Linux images, a run-owned bridge, named volumes and
engine-assigned publications on `127.0.0.1`. Compose healthchecks use an explicit
`CMD` argv list. Container image builds and pulls are unavailable here.
[Docker port publishing](https://docs.docker.com/engine/network/port-publishing/)

Native workloads on macOS and Linux get a private home and temporary directory,
declared environment values, and approved executable paths. Run native programs
in the foreground so their descendants stay in the supervised process group.
Native TCP endpoints use automatic ports and receive `SBX_HOST`,
`SBX_PORT` and a per-launch `SBX_WORKLOAD_TOKEN`. Return that token in the
`X-Sbx-Workload-Token` response header for an HTTP readiness probe. For TCP
readiness, send the token followed by a newline at connection start. Exit 98
after a bind collision to request a retry with a fresh port. The readiness token
identifies the launched workload. Application authentication is separate.

Jobs run in dependency order across `build`, `beforeReady` and `afterReady`.
A skipped conditional job satisfies dependencies. A warned failure appears in
status and blocks workloads that require that job. Build jobs and native watch
paths use debounced polling. Put staged build outputs under `SBX_BUILD_STAGE`
at their declared checkout-relative paths. The supervisor publishes staged
outputs after a successful build with stable inputs, then restarts native
consumers. In-place tools also work. The supervisor serializes builds for a
checkout within the same temporary directory, marks their evidence degraded
while they run, and restores declared outputs after a failed build.

**Declare only generated paths as outputs.** Publishing and restoring replace
each output as a whole, including anything saved into it during a build. An
output that contains a build input or directory, a watched path, the overlay, a
Compose file or an env file is refused. Other hand-written files are not
detected. An abrupt
interruption can leave partial in-place outputs. Cleanup reports the private
backup path when recovery is pending. A changed plan takes effect on a new
run.

`npm test` skips Docker by default. To run the integration test with
`busybox:1.37` already loaded locally, use Docker Engine 28+ or Docker Desktop
with Engine 28+. The Docker test defaults to `/var/run/docker.sock`. For
Docker Desktop on macOS, the per-user socket can be selected explicitly.

```sh
SBX_TEST_DOCKER=1 SBX_TEST_DOCKER_SOCKET="$HOME/.docker/run/docker.sock" node --test test/docker.test.js
```
