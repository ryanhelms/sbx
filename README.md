# sbx

Compile a plan for a disposable development instance from a directory’s runtime
files. The alpha can discover, validate, explain, approve, run and reconcile
journaled instances. The name is provisional and the npm package is private.
See [license information](NOTICE.md).
([#8](https://github.com/ryanhelms/sbx/issues/8))

## Build and install the tarball

Use Node.js 24. With the locked dependencies installed in the product checkout,
run the packaging command from that checkout.

```sh
node scripts/package-alpha.js "$release_dir"
```

The command writes the versioned tarball, its `.sha256` sidecar and
`installation.json` to the chosen release directory after verifying the exact
tarball. The record gives the host and Node version, offline install output,
and smoke test exits. The smoke test runs against a plain directory and a
separate fixture with linked-worktree metadata. The command expects the three
output filenames to be available and exits on a collision.

Install the tarball into a local prefix. The bundled dependencies keep this
installation offline even with an empty npm cache.

```sh
scratch="$(mktemp -d)"
mkdir "$scratch/home" "$scratch/prefix"
HOME="$scratch/home" npm install --offline --ignore-scripts --no-audit --no-fund \
  --global=false --no-save --no-package-lock --prefix "$scratch/prefix" \
  --cache "$scratch/cache" --userconfig "$scratch/user.npmrc" \
  --globalconfig "$scratch/global.npmrc" "$release_dir/sbx-0.1.0-alpha.0.tgz"
"$scratch/prefix/node_modules/.bin/sbx" --help
```

For checkout development, use a cache containing the locked dependency
tarballs, then run the tests and compile the fixtures.

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
./bin/sbx.js inventory --tree test/fixtures/observatory
./bin/sbx.js plan --explain --tree test/fixtures/kiln
./bin/sbx.js validate --tree test/fixtures/sundial
./bin/sbx.js plan --explain --tree test/fixtures/sundial
```

## Examples

[`examples/`](examples/README.md) holds ten small sandboxes, one directory each: a Compose app with no
overlay, a native overlay, Postgres seeding, gateway routes and checks, Podman and Kubernetes profiles, a
detected repo, CUE and Jsonnet overlays, a repo recipe and a reader plug-in. Each has a README with the
commands to run and what they print. `validate` and `plan` work on all of them with no container engine. The
examples are in the repo and not in the npm package.

```sh
./bin/sbx.js plan --explain --tree examples/01-compose-postgres-redis
```

## Discovery and planning

`--tree` selects the exact root and defaults to the current directory.
Use `--compose <file>` to choose one Compose file in the tree. Discovery rejects
ambiguous root files and automatic override stacking. Git metadata comes from the
primary or linked-worktree layout. An unavailable revision is reported as `null`.

The compiler reads `sandbox.yaml` from the selected tree when present, or
`.sbx/sandbox.yaml` when the root has none.
`--config <file>` explicitly selects a YAML or JSON overlay. Relative command-line
paths for `--config` resolve against the tree. Paths declared inside the overlay
are tree-relative and checked again after symlink resolution. Use
`--profile <name>` to select a known profile. Workload and environment coverage
includes inactive and excluded workloads.

`doctor --tree <directory>` compiles the selected profile and reports its Node,
native platform and local engine prerequisites. Pass `--docker-socket <path>` to
check an explicitly selected engine for a container profile, or bind one in
settings (see [Choosing providers](#choosing-providers)). If the engine can't do
something the plan needs, the result lists each gap under `PROVIDER_CAPABILITY`.
`validate` fails with the same code when the bound provider type can't run the plan.

`validate` and `plan --explain` return versioned JSON with source locations,
workload dispositions, environment decisions, dependencies, replaced fields,
and capability requests. Literal environment values, input values, and
command arguments are redacted in both commands. `inventory` includes literal
values and unresolved expressions as written in Compose, so review its output
before sharing. Invalid input exits 2 and reports a stable error code on stderr.

The plan format is published at [`schema/plan-v1.json`](schema/plan-v1.json).
The schema covers the plan the compiler returns and the redacted report that
`plan` and `validate` print. Every plan field is listed there, so a tool that
reads the JSON can check it first.

`init` prints a draft overlay and any unresolved decisions. `init --write`
creates `sandbox.yaml` without overwriting an existing file. `init --detect`
drafts an overlay for a repo with no Compose file. See
[Drafting an overlay from detected facts](#drafting-an-overlay-from-detected-facts).

## Detecting facts from repo files

`sbx detect [--tree <directory>] [--app <directory>] [--env-templates] [--suggest]` reads the files a repo
already holds and prints what they say about running it. It writes nothing and
runs nothing. Detection happens only when you ask for it. `inventory`, `plan`
and the other commands work as before.

Small **detectors** each read one kind of file and report **facts**. A fact is
one claim with its source:

```json
{"kind": "service-need", "service": "postgres", "version": "16", "image": "postgres:16",
 "tier": "declared", "detector": "github-actions-services",
 "source": {"file": ".github/workflows/ci.yml", "line": 14, "quote": "image: postgres:16"}}
```

The fact kinds are `workload`, `start-command`, `test-command`, `build-command`,
`setup-command`, `port`, `runtime-version`, `service-need`, `environment-key`,
`migration-job`, `seed-job`, `health-path`, `package-manager`, `framework` and
`compose-file`. An `environment-key` fact holds a key name. No fact has a field
for an environment value. Commands and quotes have inline `KEY=value` pairs and
URL passwords replaced with `[redacted]`.

Every fact has one of four trust tiers, highest first:

| Tier | Meaning |
| --- | --- |
| `declared` | The file says how to run the app. |
| `configured` | Build or framework settings show commands, versions or tools. |
| `inferred` | A dependency suggests a backing service. |
| `suggested` | Prose or a guess, such as the name of a task. |

| Detector | Tier | Files | Facts |
| --- | --- | --- | --- |
| `compose` | declared | `compose.yaml`, `compose.yml`, `docker-compose.yaml`, `docker-compose.yml` at the root | Workloads, images, commands, port targets, environment key names, and a service need for an image a recipe knows. It uses the reader that `inventory` uses. |
| `dev-containers` | declared | `.devcontainer/devcontainer.json`, `.devcontainer.json` | Image or Dockerfile, runtimes from the image and from `features`, `forwardPorts`, the linked Compose file, `postCreateCommand` as a setup command, and `containerEnv` and `remoteEnv` key names. Comments and trailing commas are allowed. |
| `github-actions-services` | declared, configured | `.github/workflows/*.yml`, `*.yaml` | Declared: each `jobs.*.services` image, its ports and its `env` key names. Configured: versions from `setup-node`, `setup-python`, `setup-go`, `setup-java`, `setup-dotnet`, `setup-ruby`, `setup-bun`, `setup-deno` and `pnpm/action-setup`. |
| `gitlab-ci-services` | declared, configured | `.gitlab-ci.yml` | Declared: `services` at the top, under `default` and in jobs, and `variables` key names. Configured: the runtime of an `image` such as `python:3.12`. |
| `package-manifests` | configured, inferred | `package.json`, `pyproject.toml`, `requirements.txt`, `go.mod`, `Gemfile`, `Cargo.toml` | Configured: `dev` or `start`, `test` and `build` scripts as `npm run <name>` commands, `engines.node`, `packageManager`, runtime versions and frameworks. Inferred: a client library such as `pg`, `mysql2` or `ioredis` as a service need. |
| `lockfile-hints` | inferred | `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`, `poetry.lock`, `uv.lock`, `Pipfile.lock`, `Gemfile.lock`, `go.sum`, `Cargo.lock` | The package manager, and client libraries as service needs. |
| `procfile` | declared | `Procfile`, `Procfile.dev` | One workload and start command per process type. `web` also gets a port read from `PORT`. |
| `dockerfile` | declared | `Dockerfile`, `Dockerfile.*`, `*.dockerfile` | From the last stage: the runtime version of the base image, or a service need when the base is a service image, `EXPOSE` ports, `ENTRYPOINT` and `CMD` as the start command, the path of an HTTP `HEALTHCHECK`, `ENV` key names and `WORKDIR`. An `ARG` default fills in `$NAME`. `Dockerfile.worker` describes a workload named `worker`. |
| `kubernetes` | declared | YAML with `apiVersion` and `kind` under `k8s/`, `kubernetes/`, `kube/`, `deploy/`, `deployment/`, `deployments/`, `manifests/` and `charts/*/templates/` | Each Deployment, StatefulSet and DaemonSet as a workload with its image, container ports, `env` names, command and the path of an HTTP probe. Service ports go to the workload the selector picks. A file with `{{` is a Helm template and is skipped. Secret and ConfigMap data, `value`, `valueFrom` and `envFrom` are never used. Kustomize and Helm are not rendered. |
| `runtime-versions` | configured | `.nvmrc`, `.node-version`, `.python-version`, `.ruby-version`, `.go-version`, `.java-version`, `.tool-versions`, `mise.toml`, `.mise.toml`, `rust-toolchain`, `rust-toolchain.toml`, `go.mod` | The runtime version. An alias such as `lts/iron` gives the runtime without a version. The `toolchain` line of `go.mod` counts only when there is no `go` line. |
| `monorepo-tools` | configured | At the root: `pnpm-workspace.yaml`, `package.json` `workspaces`, `lerna.json`, `turbo.json`, `nx.json`, `go.work` and a Cargo `[workspace]`. Anywhere: Nx `project.json`. | Each member folder that exists as a workload with its `path`. Nx counts only a project of type `application`. `turbo.json`, `nx.json` and `lerna.json` also name the tool as a framework. |
| `framework-settings` | configured, inferred | `next.config.*`, `nuxt.config.*`, `vite.config.*`, `angular.json`, `manage.py`, `config/application.rb`, `src/main/resources/application.properties`, `.yml` and `.yaml`, `Program.cs`, `Properties/launchSettings.json` | Configured: the framework, a port the file states (Angular `serve`, Spring `server.port`, ASP.NET URLs), Spring's kind of database and services, and `launchSettings.json` key names. Inferred: the framework's default port, start command and health path. The script configs of Next, Nuxt and Vite are never opened. Their name is enough. |
| `migrations` | configured | Prisma, Knex, Sequelize, TypeORM, Drizzle, Alembic, Django, Rails, Flyway, Liquibase and golang-migrate files, and `*.sql` in `migrations/` or `seeds/` | A `migration-job` or `seed-job` with the tool's usual command, such as `npx prisma migrate deploy`. Plain SQL files give a job without a command. The kind of database comes from `prisma/schema.prisma`, `ormconfig.json`, `drizzle.config.*`, `alembic.ini`, `config/database.yml`, `flyway.conf` and `liquibase.properties`. Migration and seed files are never opened. |
| `env-templates` | inferred | `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, only with `--env-templates` | The key names. See below. |
| `task-runners` | suggested | `Makefile`, `justfile`, `Taskfile.yml`, `package.json` and `composer.json` scripts, `tox.ini`, `noxfile.py`, `Rakefile` | A task named like `dev`, `test`, `build`, `setup`, `migrate` or `seed` as a command, such as `make dev`. Only the name is read. In `package.json` it covers the scripts that `package-manifests` leaves out. |

An image is named after its recipe, so `postgres:16` in CI and `pg` in a
lockfile describe the same `postgres` service. An image without a recipe is
named after the image itself. The app described by the root folder is the
workload `web`. An image or version written as an expression, such as a CI
matrix value, is left out.

A job is named `migrate` or `seed` for the root app and `<folder>-migrate` for
another folder. A connection URL is read only up to its scheme, so
`jdbc:postgresql://...` gives `postgres` and nothing else. Commands are facts to
show you. `detect` never runs one.

### Merge rules

- Facts with the same kind and subject describe one thing and are merged.
- The highest tier wins. Lower facts are kept under `overridden`, each with its
  source and `agrees: true` or `false`.
- Facts in the winning tier that agree share one result and all of their `evidence`.
- Runtime versions agree when one continues the other, or satisfies its range.
  `20` and `20.11.1` agree. So do `>=20` and `20.11`. The most specific version
  is kept, here `20.11.1`, with the evidence of both. `18` and `20` still
  disagree. So do two ranges with no exact version between them.
- Facts in the winning tier that disagree become a decision with the code
  `DETECT_CONFLICT`. It lists each candidate and its evidence. The fact stays in
  the list with the disputed fields named under `conflicts` and left empty. sbx
  never picks one.
- `inferred` and `suggested` facts carry `review: true`. A person must accept them.
- The output order is fixed and doesn't depend on the order of files or detectors.

In a monorepo, several folders can each hold an app. That is also a
`DETECT_CONFLICT` decision, of kind `app`. `--app <directory>` selects one.
Its workload is then `web`, and the manifests, lockfiles and Procfiles of the
other app folders are left out. Files at the root still count. A workspace file,
such as `pnpm-workspace.yaml`, adds its member folders to the same decision.

### Env templates

An env template is read only when you pass `--env-templates`. The core then
keeps the key name of each line and drops the rest before any detector sees it.
A value, a comment or a line that is not `KEY=value` is never stored, logged or
quoted. The evidence quote is the key. Each key is an `inferred` fact that a
person reviews. `.env`, `.env.local` and every other real dotenv file are never
read, with or without the flag.

### What detection reads and skips

The core walks the tree once and does every read. A detector gets only the text
of the files that match its patterns. It never touches the filesystem, starts a
process or uses the network. No repo code runs: no package script, no
`require`, no templating tool. Some files matter by name only, such as
`next.config.js` or a migration. A detector is told they exist and they are
never opened.

Detection skips these and never opens them:

- `.git`, `node_modules`, `vendor` and other dependency, build and tool folders,
  such as `dist`, `build`, `target`, `.venv` and `.next`.
- Secret-looking files: `.env` and `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`,
  `id_rsa*` and the other SSH key names, `.npmrc`, `.yarnrc.yml`, `.netrc`,
  `.pypirc`, `.pgpass`, `credentials*`, `secret*`, `*.tfvars`, `*.tfstate`,
  `kubeconfig`, and the folders `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker` and
  `secrets`.
- Env templates such as `.env.example`, unless you pass `--env-templates`.
- Anything a `.gitignore` in the tree hides.
- Every symbolic link, wherever it points.

The `.gitignore` support is a subset. It covers files at the root and in
folders, comments, `!` negation, a trailing `/` for folders, a leading or inner
`/` that anchors a pattern, `*`, `?`, `[...]`, `**` and backslash escapes. A file
inside an ignored folder can't be included again, as in Git. It doesn't read
`.git/info/exclude` or a global excludes file, and it doesn't know which files
are tracked.

| Limit | Value |
| --- | --- |
| `maxEntries`, directory entries looked at | 20,000 |
| `maxDepth`, folders below the root | 16 |
| `maxFileBytes`, one file read whole | 512 KiB |
| `maxPrefixBytes`, the part of a lockfile that is read | 256 KiB |
| `maxTotalBytes`, all reads together | 8 MiB |
| `maxFacts` | 2,000 |
| `maxDetectorFiles`, files one detector is given | 500 |
| `maxMilliseconds` | 10,000 |

A reached limit is listed under `limits.hit` with the code `DETECT_LIMIT`. A
file over `maxFileBytes`, a folder below `maxDepth` or a file past
`maxDetectorFiles` is left out and the scan goes on. The other limits stop the scan. A `.gitignore` over 64 KiB also stops
it, because its rules decide what is safe to open.

### Output

```json
{
  "version": 1,
  "tree": { "root": "/work/lantern-shop", "kind": "git", "git": {} },
  "facts": [
    {
      "kind": "service-need", "service": "postgres", "version": "16", "image": "postgres:16", "tier": "declared",
      "evidence": [{ "detector": "github-actions-services", "file": ".github/workflows/ci.yml", "line": 14,
                     "quote": "image: postgres:16" }],
      "overridden": [{ "tier": "inferred", "detector": "package-manifests", "agrees": true,
                       "source": { "file": "package.json", "line": 13, "quote": "\"pg\" in dependencies" } }]
    }
  ],
  "decisions": [],
  "warnings": [],
  "skipped": { "env-template": 1 },
  "limits": { "maxEntries": 20000, "hit": [] }
}
```

`skipped` counts entries by reason: `folder`, `secret`, `env-template`,
`gitignored`, `symlink`, `depth`, `too-large`, `detector-limit`, `other-app`,
`special` and `unreadable`. A file a detector can't parse becomes a warning with its file and
line, and the other files still count. A warning can name a field and never
quotes a value. The
report format is published at [`schema/facts-v1alpha1.json`](schema/facts-v1alpha1.json),
and every detector's facts are checked against it.

`detect` exits 0 for a complete report. It exits 1 when the report has an open
decision or a reached limit, and still prints the whole report. It exits 2 for
invalid input, such as an `--app` outside the tree.

For the [worked fixture](test/fixtures/detect/worked), a Next.js and Prisma app
with CI service containers and no Compose file, the facts are: the `web`
workload with `npm run dev` from `package.json` line 6, `postgres` 16 from
`ci.yml` line 14 with Prisma and `pg` as agreeing evidence, `redis` 7 from
`ci.yml` line 20 with `ioredis` as agreeing evidence, the `migrate` job
`npx prisma migrate deploy` from `prisma/migrations`, Node 20 from `.nvmrc` and
the CI setup step, the frameworks `next` and `prisma`, and npm as the package
manager. With `--env-templates` and a `.env.example`, each of its keys, such as
`DATABASE_URL`, `REDIS_URL` and `STRIPE_SECRET_KEY`, is an inferred
`environment-key` fact for `web`.

## Drafting an overlay from detected facts

`sbx init --detect` turns the detected facts into a draft overlay for this
machine. The pipeline has four steps:

1. **Detect.** The detectors read the repo's files and report facts, as `sbx detect` does.
2. **Scan the machine.** sbx looks at what is installed: the bound container
   engine, the language runtimes and package managers on `PATH`, and the images
   the engine already holds.
3. **Match.** Each need is matched to something the machine has. Every choice
   records the rule that made it, the facts behind it and what the scan showed.
4. **Draft.** The choices become a `sandbox/v1alpha2` overlay with a comment on
   each line that names its evidence.

```sh
sbx init --detect --env-templates            # print the proposal
sbx init --detect --env-templates --write    # also create .sbx/sandbox.yaml
sbx validate                                 # compile the plan from the written overlay
```

Then review and enroll the tree, and start it with `up`, as for any overlay.
See [Approving a checkout family](#approving-a-checkout-family).

`init --detect` installs nothing, pulls nothing and starts nothing. It takes
`--tree`, `--app <directory>`, `--env-templates` and `--profile` as `detect`
does, and `--docker-socket <path>` to name the engine. Plain `init` and
`init --write` work as before.

After `--write`, the plan is compiled from the overlay alone. Detection is not
run again, so a later change to `package.json` or a CI file changes nothing
until you draft again. Review and trust work as for any other overlay.

### What the machine scan runs

The scan runs only programs that are already installed, and asks each one only
for its version:

| Looked for | Command |
| --- | --- |
| Node, Python, Ruby, Go, Java, Rust, PHP, Bun, Deno | `<tool> --version` (`go version` for Go) |
| npm, pnpm, yarn, pip, Poetry, uv, Bundler, Cargo | `<tool> --version` |
| The bound container engine | The same read-only identity request as `providers test`, then its list of local images |

- The names and arguments are fixed. Nothing in the repo can add or change one.
- A tool is taken only from an absolute `PATH` folder outside the tree. Relative
  and empty entries are dropped. A file that is in the tree, or a link that
  leads into it, is passed over. So `node_modules/.bin/node` is never run, even
  when it is first on `PATH`.
- Each command starts in `/`, without a shell, with a 3 second limit and 16 KiB
  of output. Its environment holds `PATH`, `HOME`, `LC_ALL` and settings that
  tell Corepack, Go and rustup not to download anything.
- A version manager shim answers from `/`, so it reports its default version and
  not the one a file in the repo selects.
- A macOS placeholder in `/usr/bin` that would offer to install the real tool
  counts as not installed.
- The engine is opened only if settings or `--docker-socket` name it. Nothing is
  created, pulled, started or removed. Without an engine the scan says so and
  goes on.

### Matching rules

| Need | Rule | Result |
| --- | --- | --- |
| An app whose image a file names | `declared-image` | Container from that image. |
| An app with a start command, and its runtime installed at a version the repo accepts | `native-runtime` | Native. The port flag of a known dev server is bound to the run's port. |
| The same app, with the runtime missing or wrong, and the runtime image already local | `runtime-image` | Container from the runtime image, with the app folder mounted read-only. Always a `DETECT_MOUNT` decision. |
| A backing service that a recipe covers | `service-recipe` | Container at the version the facts name, with the recipe's generated password. |
| A backing service with no recipe | `service-image` | Container from the named image. |
| A backing service whose named version is not local, with another version of it local | `service-nearest` | Container from the nearest local version. Always a `DETECT_VERSION_NEAREST` decision. |
| A migration or seed job | `job-app-runner` | A `beforeReady` job in the app's runner, with the app's environment. It needs the database. |
| An env key that names one detected service, such as `DATABASE_URL` or `REDIS_URL` | `env-connection` | Bound to the run's address for that service, with its generated password. |

Runtime versions agree when one continues the other or satisfies its range. See
[Merge rules](#merge-rules). An installed `20.11.1` matches `.nvmrc` `20` and
`>=20`.

A need with no safe match becomes a decision. sbx never picks for you, never
pulls an image and never installs a runtime.

| Code | Meaning |
| --- | --- |
| `DETECT_RUNTIME_MISSING` | The runtime is not installed, and its image is not local. |
| `DETECT_RUNTIME_VERSION` | The installed runtime is another version than the repo asks for. |
| `DETECT_IMAGE_NOT_LOCAL` | The engine does not hold the image. Pull it yourself, then draft again. |
| `DETECT_VERSION_NEAREST` | The draft uses another local version of the image. |
| `DETECT_MOUNT` | The draft asks for the `mount` capability. See [Mounting the tree](#mounting-the-tree-into-a-container). |
| `DETECT_COMMAND` | The start command needs a shell or is unknown. Write `argv` yourself. |
| `DETECT_JOB` | A job has no clear command or no runner to share. |
| `DETECT_EXTERNAL_API` | A client library of an outside API, such as S3. Choose a fake or leave it out. |
| `DETECT_ENVIRONMENT` | An env key with no safe binding. Choose `drop`, or `bind` to a fake. |
| `DETECT_SUGGESTED` | Only with `--suggest`: a fact that an agent alone stands behind. The draft does not use it. |
| `PROVIDER_UNBOUND` | Containers are needed and no engine answered. The message says how to set one up. |
| `DETECT_CONFLICT` | Passed on from detection, such as two app folders. |

### The proposal

`init --detect` prints JSON with `version: 1`:

| Field | Holds |
| --- | --- |
| `draft` | The overlay as YAML text, with its comments. |
| `overlay` | The same overlay as data. |
| `file` | Where `--write` puts it: `.sbx/sandbox.yaml`. `written` is set after a write. |
| `proposal` | One row per item: what is proposed, its tier and its evidence in a sentence. |
| `matching` | One row per choice: `item`, `runner`, `rule`, `why`, the `facts` and what the `machine` showed. |
| `decisions`, `unresolved` | The open decisions, each with a code, the item and a message. |
| `machine` | The scan: `engines`, `runtimes`, `managers` and `images`. |
| `warnings`, `limits` | As in the `detect` report. |

For the [worked fixture](test/fixtures/detect/worked) with a `.env.example`, on
a machine with Docker, Node 20.11.1 and local `postgres:16` and `redis:7`
images, the draft is:

```yaml
# DECISION NEEDED (DETECT_ENVIRONMENT): STRIPE_SECRET_KEY (from .env.example). Choose drop, or bind to a fake.
apiVersion: sandbox/v1alpha2
source: {kind: detected}
services:
  web:
    run: native          # evidence: package.json:6 (configured); node 20.11.1 matches .nvmrc:1
    argv: [npm, run, dev, --, --port, "${services.web.hostPort}"]
    endpoint: {port: auto}  # the run chooses the port and passes it as SBX_PORT
    needs: [migrate, redis]
  postgres:
    run: container       # evidence: .github/workflows/ci.yml:14 (declared); also prisma/schema.prisma:2 (configured), ...; postgres recipe
    image: postgres:16
    endpoint: {port: 5432}  # evidence: .github/workflows/ci.yml:18 (declared)
  redis:
    run: container       # evidence: .github/workflows/ci.yml:20 (declared); also package-lock.json:9 (inferred), ...; redis recipe
    image: redis:7
    endpoint: {port: 6379}  # evidence: .github/workflows/ci.yml:22 (declared)
jobs:
  migrate:
    stage: beforeReady   # evidence: prisma/migrations/0001_init/migration.sql:1 (configured)
    argv: [npx, prisma, migrate, deploy]
    needs: [postgres]
environment:
  - services: [web, migrate]
    bind:
      # REVIEW: evidence: .env.example:1 (inferred); matched to postgres
      DATABASE_URL: "postgres://postgres:${generated.pg-password}@127.0.0.1:${services.postgres.hostPort}/postgres"
      # REVIEW: evidence: .env.example:2 (inferred); matched to redis
      REDIS_URL: "redis://127.0.0.1:${services.redis.hostPort}"
  - services: [postgres]
    bind:
      # evidence: .github/workflows/ci.yml:16 (declared); postgres recipe generates it, a value is never read
      POSTGRES_PASSWORD: "${generated.pg-password}"
  # DECISION NEEDED: STRIPE_SECRET_KEY (from .env.example). Choose drop, or bind to a fake.
```

- Each line that comes from a file names the file, the line and the tier.
- `REVIEW:` marks a guess: an inferred fact, a default port or a mount.
- `DECISION NEEDED` marks what you must settle before the plan is complete.
- The draft holds no secret. It has env key names, references such as
  `${services.postgres.hostPort}` and `${generated.pg-password}`, and nothing
  read from an env file or a CI variable.

`--write` creates `.sbx/sandbox.yaml` for its owner only (mode `0600`, in a
`0700` folder). It never replaces a file. If the tree already holds an overlay,
at `sandbox.yaml`, `.sbx/sandbox.yaml` or in a frontend language, it stops with
`CONFIG_EXISTS`. Remove or rename that file first.

### `sandbox/v1alpha2`

`sandbox/v1alpha2` is `sandbox/v1alpha1` with four additions. A `v1alpha1`
overlay is read exactly as before and compiles to the same plan.

| Addition | Meaning |
| --- | --- |
| `source: {kind: detected}` | The overlay is self-contained and was drafted by `init --detect`. Each entry under `services` is a workload of its own, with no `workload` block. The env keys its rules bind are declared for it. |
| `environment[].services: [a, b]` | A list selects each named workload exactly. |
| `${generated.<name>}` | A random test value made for each run: 24 bytes as hex. Every use of one name gets the same value. It is allowed in environment values only. The plan, the grant and the reports hold the reference and never the value. Logs redact it. |
| `services.<id>.mount: {path, target}` | Asks for the `mount` capability, described below. |

The planner also finds `.sbx/sandbox.yaml` when the tree root has no
`sandbox.yaml`. Having both is an error, as for any two overlays. The schema is
published at [`schema/sandbox-v1alpha2.json`](schema/sandbox-v1alpha2.json).

### Mounting the tree into a container

Until now a container could never see a host path. The `mount` capability is the
one exception, and it is narrow:

```yaml
services:
  web:
    run: container
    image: node:20
    mount: {path: ".", target: /workspace}   # read-only, always
    argv: [npm, run, dev, --, --port, "3000", --hostname, "0.0.0.0"]
    endpoint: {port: 3000}
```

- One mount per workload. `path` is a real directory inside the tree. No part of
  it may be a link.
- It is always read-only. The overlay has no field that asks for more.
- `target` is an absolute path in the container. System directories such as
  `/proc`, `/etc` and `/run` are refused. The command starts in `target`.
- It needs a local `image`. It can't be combined with `build`, and no volume may
  sit at or under `target`.
- Trust review lists it as a `mount` row with the real host directory. A run
  without that row in its grant stops with `TRUST_MOUNT`. The directory is
  checked again just before the container is created.
- The engine must list the `mount` capability. Docker does. Podman and
  Kubernetes do not, and a runtime plug-in has it only by declaring it. On an engine without it,
  `validate` fails with `PROVIDER_CAPABILITY`, and the engine is never sent a
  mount request.
- Docker gets exactly one read-only bind of that directory. Its request check
  refuses any other bind, a writable bind and a bind the grant didn't name.
  `engineOptions` can't add one.

Know the risks before you approve it:

- **The container can read every file in that directory.** That includes `.git`,
  a real `.env` and anything else `detect` refuses to open. Mount a subfolder if
  the app allows it.
- **Read-only limits what works.** The app can't write a build cache or install
  packages into the tree, and a native dependency built for your host may not
  load in the container. Installing the runtime is the better fix. The mount is
  a fallback.
- The image is still code you chose to run. The mount doesn't make it safer.

`init --detect` proposes a mount only when the runtime is missing or wrong, the
runtime image is already local and the engine can mount. The draft marks it for
review, and it is always a `DETECT_MOUNT` decision.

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
| `postgres` | Generate a 24-byte hex test password under `POSTGRES_PASSWORD` when Compose and the overlay leave the key undeclared. A declared source key still needs an environment decision. Seed jobs use the `postgres` seeder. |
| `mysql` | Generate a 24-byte hex test password under `MYSQL_ROOT_PASSWORD` in the same way. Seed jobs use the `mysql` seeder. |
| `mariadb` | Generate a 24-byte hex test password under `MARIADB_ROOT_PASSWORD` in the same way. Seed jobs use the `mysql` seeder. |

Recipes are data, checked against [`schema/recipe-v1alpha1.json`](schema/recipe-v1alpha1.json).
A repo can add its own as YAML or JSON files under `.sbx/recipes/`. A repo recipe
beats a built-in one for the same image, and a recipe limited to a tag with
`tags` beats one for every tag. Two repo recipes for the same image and tags are
an error. Every value a recipe generates appears in the plan, so a changed
recipe needs a new trust review. A recipe may also describe `ports`, a `probe`,
`storage` paths, `connection` strings and a `seeder`. The plan applies
`generated` and uses `seeder` to choose the seeder of a seed job. The other
fields are listed for later use.

`recipes` lists the built-in recipes. `recipes --tree <directory>` adds the
repo's recipes and shows which recipe each image in the source matched.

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

## Writing the overlay in CUE, Jsonnet or Pkl

YAML stays the main format. If you want reuse, types or loops, write the overlay
in CUE, Jsonnet or Pkl. sbx runs the language's own evaluator to turn the file
into plain JSON. It then treats that JSON exactly like a YAML overlay: same
schema, same plan, same approval. The richer language never runs inside the plan.

sbx picks the frontend by file extension. With no `--config`, it looks for
`sandbox.yaml` at the root, then `.sbx/sandbox.cue`, `.sbx/sandbox.jsonnet` and
`.sbx/sandbox.pkl`. If more than one exists, it fails with `CONFIG_AMBIGUOUS`.
The [frontend fixtures](test/fixtures/frontends) hold one sandbox in all four
languages. They compile to the same plan.

```cue
// .sbx/sandbox.cue
package sandbox
#Redis: {run: "container", image: "redis:7"}
apiVersion: "sandbox/v1alpha1"
services: {
	sessions: #Redis
	jobs:     #Redis
}
```

Values known only at run time still use `${...}` references, in every language.

**Where the evaluator comes from.** Only your machine says where an evaluator
is. Set it in machine settings, or in the private settings of one checkout:

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
tools:
  cue: {path: /opt/homebrew/bin/cue}
  jsonnet: {path: /opt/homebrew/bin/jsonnet}
  pkl: {path: /opt/homebrew/bin/pkl}
```

sbx never searches `PATH` and never takes the path from the repo. A `tools`
block in `.sbx/config.yaml` fails with `SETTINGS_SCOPE`. The evaluator must live
outside the tree. sbx hashes it before each use.

**What evaluation may not do.** It can't read the clock, random numbers,
environment variables or the network, and it can't run programs. It reads files
inside the tree only. The evaluator runs without a shell, with an almost empty
environment, an empty temporary home, a 20-second limit and a 512 KiB output
limit. sbx kills its whole process group when a limit is hit. The config file
must be a regular file inside the tree, at most 512 KiB, and not a link.

| Language | How it runs | Enforced by the evaluator's flags and environment | Enforced by a scan before it runs |
| --- | --- | --- | --- |
| CUE (tested with v0.18.0) | `cue export --out json <file>` | No `--inject` or `--inject-vars`, so tags stay unset. `CUE_REGISTRY=none`, so no module is fetched. With no `cue.mod` at the tree root it runs in an empty directory, where only the standard library can be imported. | `@tag`, `@embed` and `@extern` are refused. An import must be the standard library or a package of the module at the tree root. Package directories and their `.cue` files must not be links. `cue.mod/pkg`, `usr` and `gen` are refused. |
| Jsonnet (tested with go-jsonnet v0.22.0) | `jsonnet -- <file>` | No `--ext-*`, `--tla-*` or `--jpath`, and no `JSONNET_PATH`. So `std.extVar` fails and imports resolve only beside the importing file. | Jsonnet has no flag that confines imports. sbx reads every import of the file and of the files it imports. Each must be a relative path to a regular file inside the tree, with no link on the way. `importbin` is refused. |
| Pkl (tested with 0.33.1) | `pkl eval --format json --color never --root-dir <tree> --allowed-modules file: --allowed-resources 'file:,prop:pkl\.outputFormat$' --no-cache --no-project --settings pkl:settings --timeout <s> --working-dir <empty dir> <file>` | Modules and `read()` reach only files under the tree, checked after links. `env:`, `prop:`, `https:` and `package:` are refused. No project file, package cache, external reader or user settings is loaded. | `pkl:platform` and `pkl:release` are refused, in the file and in modules it imports by a plain relative path. Pkl loads its standard library whatever the flags say. |

The Pkl scan is the one weak check: a module reached through a glob or an
escaped string is not scanned. It could report the operating system or the Pkl
version. It still can't read the environment, files outside the tree or the
network. Memory is not limited beyond the time limit.

**`sbx config render`** prints the JSON that sbx checks:

```sh
sbx config render                          # the default overlay
sbx config render --config .sbx/sandbox.pkl
```

```json
{
  "version": 1,
  "source": {
    "file": ".sbx/sandbox.cue",
    "frontend": "cue",
    "tool": {"path": "/opt/homebrew/bin/cue", "sha256": "f176…", "version": "0.18.0"}
  },
  "config": {"apiVersion": "sandbox/v1alpha1", "services": {}}
}
```

For a YAML or JSON overlay, `config` is the parsed file and `frontend` and `tool`
are `null`. `config render` does not apply the overlay schema. `validate` does.
An error in rendered JSON names the source file and a JSON pointer, such as
`{"file": ".sbx/sandbox.cue", "line": 1, "column": 1, "path": "/services/jobs"}`.

**Approval.** Review and approval use only the rendered JSON. The plan gains a
`frontend` entry, `trust review` shows it, and the grant pins the evaluator's
path and SHA-256, the SHA-256 of the source file and the SHA-256 of the rendered
JSON. sbx renders again on every `trust check` and `up`. If the evaluator, the
source or the output changed, it fails with `TRUST_FRONTEND` until you review
again. Plans and grants for YAML overlays are unchanged.

| Code | Meaning |
| --- | --- |
| `FRONTEND_UNAVAILABLE` | No evaluator is set for this language, or it is missing, not executable or inside the tree. |
| `FRONTEND_ESCAPE` | The scan refused a construct. The location names the file and line. |
| `FRONTEND_FAILED` | The evaluator exited with an error. The message carries up to 4 KiB of its stderr. |
| `FRONTEND_OUTPUT` | The output is not JSON, not UTF-8, too large or too deeply nested. |
| `FRONTEND_TIMEOUT` | The evaluator ran past the time limit. |
| `CONFIG_AMBIGUOUS` | The tree holds more than one default overlay file. |
| `TRUST_FRONTEND` | The evaluator, the source file or the rendered JSON differs from the grant. |

## Engine options

The plan asks an engine for neutral resources: a private network for the run,
volumes, workloads and loopback endpoints. It never names an engine's own
objects. When one workload needs engine-only tuning, put it in the overlay under
that engine's type:

```yaml
services:
  api:
    engineOptions:
      docker:
        memory: 512m
        cpus: 1.5
      kubernetes:
        resources: {cpu: 500m, memory: 512Mi}
```

Each engine type owns the schema of its options and checks them, whichever
engine is bound. Other engines ignore them. Options for a type that isn't
registered on this machine stay in the plan, unchecked and unused. The plan
lists them under `warnings` as `ENGINE_OPTIONS_IGNORED`, with the file, line and
column. `plan` and `validate` show option names and redact their values.

The Docker schema is an allow-list. Anything not in this table fails with
`INVALID_ENGINE_OPTIONS` at the field:

| Option | Value | Effect |
| --- | --- | --- |
| `memory` | A size such as `512m` or `2g` (units `k`, `m`, `g`) | Memory limit. |
| `shmSize` | A size | Size of `/dev/shm`. |
| `cpus` | A number above 0 | CPU limit. |
| `pidsLimit` | An integer from 1 | Process limit. |
| `ulimits` | `core`, `memlock`, `nofile`, `nproc` or `stack`, each `{soft, hard}` | Resource limits. |
| `tmpfs` | A map from an absolute container path to `{}` or `{size}` | In-memory mounts, at most 16. |
| `platform` | `linux/<arch>` or `linux/<arch>/<variant>` | Which platform of the image to run. |
| `stopSignal` | `SIGTERM`, `SIGINT`, `SIGQUIT`, `SIGHUP`, `SIGUSR1` or `SIGUSR2` | The signal that asks the workload to stop. |
| `user` | A user, or `user:group`, by name or number | Who the workload's command runs as. |

No option can weaken a safety rule. The list holds no privileged mode, no host
network, PID or IPC namespace, no added capability, no host path or bind mount,
no device, no publication and no label. The native engine takes no options.

`engineOptions.podman` takes the same options, except `platform`. Podman's
Docker API ignores a platform and would run the local image as it is, so sbx
does not offer the option. A workload on Podman gets only `engineOptions.podman`.

The Kubernetes schema is an allow-list too. It holds one option:

| Option | Value | Effect |
| --- | --- | --- |
| `resources` | `{cpu, memory}`, and optionally `requests: {cpu, memory}` and `limits: {cpu, memory}` | CPU and memory of the pod's container. `cpu` and `memory` set the request and the limit to the same amount. `requests` and `limits` override them. CPU is a quantity such as `500m` or `1.5`. Memory is a quantity such as `512Mi` or `1Gi`. |

Nothing else is accepted: no node selector, runtime class, service account,
security context, host field, label or annotation.

Engine options are part of the grant. Adding or changing one fails `trust
check` and `up` with `TRUST_ENGINE_OPTIONS` until you review and enroll again. A
plan without engine options compiles to the same plan and the same grant as
before.

## Choosing providers

A provider is an outside tool that sbx uses, such as Docker. Settings files pick
which provider fills each port. With no settings files, containers use `docker`
and processes use `native`, and Docker needs `--docker-socket` as before.

There are three settings files. All use `apiVersion: sbx.config/v1alpha1` and the
[config schema](schema/config-v1alpha1.json).

| File | Owner | May hold |
| --- | --- | --- |
| `~/.config/sbx/config.yaml` (or `$XDG_CONFIG_HOME/sbx/config.yaml`) | Your machine | `providers`, `defaults`, `bindings`, `profiles`, `tools` |
| `.sbx/config.yaml` in the tree | The repo, checked in | `bindings`, `profiles`, `supports` |
| `~/.config/sbx/trees/<hash>.yaml` | Your machine, for one checkout | `providers`, `bindings`, `profiles`, `tools` |

The private file for a checkout lives beside the machine file, outside every
checkout. `<hash>` is the SHA-256 of the tree root's real path, in hex.
`sbx providers ls` and `sbx config explain` print the exact path under `files`.
No file inside a checkout can define an instance or a location. In the tree sbx
reads only `.sbx/config.yaml`. It ignores `.sbx/config.local.yaml` and any other
settings-like file.

Your machine defines the engines:

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
providers:
  docker-local:
    type: docker
    socket: /var/run/docker.sock
defaults:
  docker: docker-local        # what `{type: docker}` means on this machine
bindings:
  runtime: docker-local
```

The repo asks for an engine by type, or by a name the machine defines:

```yaml
# .sbx/config.yaml
apiVersion: sbx.config/v1alpha1
bindings:
  runtime: {type: docker}
profiles:
  alt:
    bindings:
      runtime: docker-alt
supports:
  runtime: [docker]
```

- An **instance** is one configured provider with a name, a `type` and that type's
  options. Each type owns the schema of its options. Docker and Podman take `socket`.
  Kubernetes takes `context`, `kubectl`, `kubeconfig` and `namespacePrefix`. See
  [Running on a local Kubernetes cluster](#running-on-a-local-kubernetes-cluster).
- A **binding** says which instance fills a port. It is an instance name or
  `{type: <type>}`. A type becomes `defaults.<type>` from the machine file. If
  there is none, it becomes the built-in instance of that type.
- The ports are `runtime` (the one container engine of a run), `processes`
  (native programs) and `evidence` (who owns a listening port). `evidence` is
  bound by type name: `darwin`, `linux` or an installed evidence plug-in. The
  default is the source for your platform. Bindings for other ports are kept
  but not used yet. `providers ls` lists them under `ignored`.
- `--profile <name>` also selects `profiles.<name>.bindings` from the settings files.
  Commands that compile a plan still need the overlay or the source to know that profile.

sbx has ten ports. `providers ls` lists each one with its provider types. Settings
bind the first two. The others are fixed.

| Port | Provider types | What a provider does |
| --- | --- | --- |
| `runtime` | `docker` | Creates, starts, watches and removes containers. |
| `processes` | `native` | Starts, watches and stops native programs. |
| `source reader` | `compose`, `overlay`, reader plug-ins | Turns repo files into inventory rows. |
| `recipe` | `builtin`, `repo` | Supplies safe defaults for known images. |
| `seeder` | `postgres`, `mysql`, `sqlite` | Fills an empty database with generated rows. |
| `evidence` | `linux`, `darwin` | Proves that a listener belongs to the run. |
| `image source` | `preloaded` | Resolves an image reference to the exact ID on the engine. It never pulls. |
| `secret source` | `generated` | Makes the random test values and test logins of one run. |
| `check runner` | `http`, `command` | Runs one declared check and answers pass or fail with a code. |
| `store` | `local-files` | Keeps run records, locks, private files and grants in private directories. |

Pulling and building an image are capabilities an image source must list: `pull`
and `build`. No built-in source lists either, so images must already be on the
engine. A plan that names a build shows a `build` row in `trust review`, and a run
still refuses it.

**Precedence.** Each port is decided by the first layer that binds it:
command-line flag (`--docker-socket`), profile, private settings for the
checkout, shared repo settings, machine settings, built-in default. Inside the profile layer the
files keep the same order: private, shared, machine.

**The safety rule.** Only machine or private settings say where an engine is.
A shared repo file may name an instance or a type. It may not hold `providers`,
and no binding may carry options such as a socket, context, host or executable
path. sbx refuses such a file with `PROVIDER_LOCATION`. A checkout can ask but
can't grant. The shared file must be a regular file at its fixed path.
A symbolic link is refused. `down` and `gc` read nothing inside the checkout,
so nothing a checkout holds can block or redirect cleanup. They follow the run
journal, not today's bindings. See [Run journals and cleanup](#run-journals-and-cleanup).

**Local engines only.** An engine location must be on this machine. For Docker
and Podman that is an absolute path to a Unix socket. A location that reads as a remote
address, such as `tcp://host:2375`, `ssh://host` or `host:2376`, is refused with
`PROVIDER_REMOTE`. This holds in settings, for `--docker-socket` and for a
location recorded in a run journal. Docker over TCP is refused even on
loopback. No setting allows a remote engine.

```sh
sbx providers ls                     # ports, types, instances, and what is bound from which layer
sbx providers test                   # probe each bound instance
sbx providers test docker-local      # probe one instance
sbx config explain                   # every setting, with its layer, file, line and column
sbx config explain bindings.runtime  # which layer chose the engine
```

`providers test` opens the instance and asks for its identity. For Docker this
is the same check `doctor` runs. It reports the capabilities and never starts or
removes anything. It exits 1 when an instance is not ready. `config explain`
marks a value `overridden` when a higher layer replaced it. Settings hold names
and locations only, never secrets, so every value is shown. All three commands
accept `--tree`, `--profile` and `--docker-socket`.

| Code | Meaning |
| --- | --- |
| `PROVIDER_UNBOUND` | A binding names an instance that isn't defined, or a type with no default instance on this machine. |
| `PROVIDER_UNKNOWN` | A binding or a bound instance names a type that isn't registered. |
| `PROVIDER_CAPABILITY` | The bound provider can't fill the port, or lacks something the plan needs. |
| `PROVIDER_LOCATION` | The shared repo file defines an instance, or a binding carries options. |
| `PROVIDER_REMOTE` | An instance, a flag or a run journal names an engine that is not on this machine. |
| `PROVIDER_EXECUTABLE` | A bound instance names a program, such as `kubectl`, that is missing, not executable or inside the tree. |
| `SETTINGS_SCOPE` | `defaults` appears outside the machine file, or `tools` appears in the shared repo file. |
| `INVALID_SETTINGS`, `UNSUPPORTED_VERSION` | A file breaks the schema, or an instance's options break its type's schema. |
| `SETTING_NOT_FOUND` | `config explain` was given a setting that doesn't exist. |

Each error carries the file, line and column of the field to fix.

### Podman

The `podman` type runs containers on a local Podman service. It uses Podman's
Docker-compatible API, so it shares the Docker adapter. It needs Podman 6.2 or
newer on Linux. Rootless and rootful services both work.

Start the API socket, load the images, and name the socket in machine settings:

```sh
systemctl --user enable --now podman.socket   # rootless: $XDG_RUNTIME_DIR/podman/podman.sock
podman pull docker.io/library/busybox:1.37
```

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
providers:
  podman-local:
    type: podman
    socket: /run/user/1000/podman/podman.sock
defaults:
  podman: podman-local
bindings:
  runtime: podman-local
```

A repo can then ask for `runtime: {type: podman}`. There is no flag for the
Podman socket and no default socket: each user has their own. `--docker-socket`
always means Docker. `doctor`, `providers test`, grants and run journals name the
instance as they do for Docker, and `down` and `gc` reopen it from the journal.

What differs from Docker:

- **Identity.** sbx asks `/version` and Podman's own `/libpod/info`. The service
  must name itself `Podman Engine`, be 6.2 or newer and run on Linux. Podman has
  no daemon ID, so the identity is `podman:rootless:<digest>` or
  `podman:rootful:<digest>`. The digest covers the host name and the storage
  paths. A service with other storage is another engine, and a run stops with
  `ENGINE_CHANGED`. An upgrade keeps the identity.
- **Linux only.** A published port lands where the service runs. On macOS and
  Windows that is a virtual machine, not this machine's loopback, so the
  provider fails with `ENGINE_UNSUPPORTED` there.
- **Loopback is proven, not assumed.** A Podman network cannot default a
  publication to `127.0.0.1` as a Docker bridge can. Every publication names
  `127.0.0.1`. After each start sbx reads the bindings back from the container
  list and from the container itself. If any is on another address, it stops the
  workload and fails with `ENGINE_PUBLICATION`.
- **Volumes** are passed as named binds (`<volume>:<target>:ro|rw[,nocopy]`),
  because Podman ignores `nocopy` on a mount. A mount target that holds a colon
  is refused.
- **Health checks.** Podman ignores `start_interval`. Checks in the start period
  run at the normal interval.
- **`platform`** is not an engine option. See [Engine options](#engine-options).

Rootless notes: the service runs as you, and so do the containers. Memory, CPU
and process limits need cgroup v2 with those controllers delegated to your user.
A `ulimits` value above your own hard limit fails at start. Ports below 1024
inside a container are fine, because sbx lets Podman choose the loopback port.

## Running on a local Kubernetes cluster

The `kubernetes` provider type runs the container workloads of a plan on a
cluster on this machine. The same `sandbox.yaml` runs on Docker or on the
cluster. Only the settings change. [kind](https://kind.sigs.k8s.io/) is the
tested cluster tool. k3d, minikube and Docker Desktop may work and are untested.
`providers test` names the tool it found.

Set up a kind cluster and load the images the plan uses. sbx never pulls or
loads an image itself:

```sh
kind create cluster --name sbx
# once for each image of the plan
docker save --platform linux/arm64 busybox:1.37 -o busybox.tar
kind load image-archive busybox.tar --name sbx
```

Use the platform of the cluster's nodes: `linux/arm64` or `linux/amd64`. The
shorter `kind load docker-image busybox:1.37 --name sbx` is fine when Docker
holds the image for one platform only. It fails with `content digest ... not
found` when Docker uses the containerd image store and holds a multi-platform
image.

Your machine says where the cluster is and which `kubectl` reaches it:

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
providers:
  docker-local:
    type: docker
    socket: /var/run/docker.sock
  kind-dev:
    type: kubernetes
    context: kind-sbx                 # must point at a cluster on this machine
    kubectl: /usr/local/bin/kubectl   # absolute path, never searched for
    kubeconfig: /home/me/.kube/config # optional, defaults to ~/.kube/config
    namespacePrefix: sbx-             # optional, the default
defaults:
  docker: docker-local
  kubernetes: kind-dev
bindings:
  runtime: docker-local
```

The repo picks engines by type, and offers the cluster under a profile:

```yaml
# .sbx/config.yaml
apiVersion: sbx.config/v1alpha1
bindings:
  runtime: {type: docker}
profiles:
  k8s:
    bindings:
      runtime: {type: kubernetes}
supports:
  runtime: [docker, kubernetes]
```

```sh
sbx providers test kind-dev      # identity, the cluster tool found, capabilities
sbx validate --profile k8s       # fails early when the plan needs what the cluster cannot do
sbx trust review --profile k8s   # the grant pins the provider type and kubectl
sbx up --profile k8s             # same app, now in its own namespace
```

**What each resource becomes.**

| Resource | Docker | Kubernetes (local cluster) |
| --- | --- | --- |
| Run boundary | Labels on every object | One namespace for each run network, named `<prefix><object token>` |
| Network | Bridge network | The namespace, with a `NetworkPolicy` that allows traffic inside it and DNS only |
| Volume | Named volume | `PersistentVolumeClaim` in the namespace, 1Gi, default storage class |
| Workload | Container | One bare `Pod` with `restartPolicy: Never`, and a headless `Service` for each network alias |
| Endpoint | Published on `127.0.0.1` | `kubectl port-forward --address 127.0.0.1`, started and owned by sbx |
| Health | Engine health check | Readiness probe that runs the health command |
| Engine identity | Daemon ID | Context name, UID of the `kube-system` namespace, and server URL |
| Cleanup proof | Exact ID and labels | Exact UID and labels. A delete carries the UID as a precondition |

**Safety rules.**

- The cluster must be local. Before any other call sbx reads the context's
  server URL with `kubectl config view --minify`. The host must be `127.0.0.1`,
  `::1` or `localhost`, over HTTPS, with no proxy. Anything else fails with
  `PROVIDER_REMOTE`. No setting allows a remote cluster. Every later call names
  that server itself, so a kubeconfig that changes afterwards cannot redirect it.
- A context that uses a credential plug-in (`exec` or `auth-provider`) is refused
  with `ENGINE_UNSUPPORTED`. sbx starts no program but `kubectl`.
- `kubectl` comes only from machine or private settings. It must live outside the
  tree. The grant and the run journal pin it by real path and SHA-256. sbx hashes
  it before use and again when the file changes. A different program fails with
  `TRUST_PROVIDER` at `up` and with `ENGINE_KUBECTL` afterwards.
- Every call passes `--context`, `--kubeconfig`, `--request-timeout` and
  `--server`. It runs without a shell, with an empty environment, in its own
  process group, with a time limit and bounded output. Manifests go in as JSON on
  stdin.
- A journal ID holds the object's kind, namespace, name and UID. A namespace is
  deleted only when its UID still matches. The delete request carries the UID as
  a precondition, so the API server refuses it if another namespace took the
  name. sbx then waits until the namespace is gone.
- A pod never has `privileged`, `hostNetwork`, `hostPID`, `hostIPC`, a `hostPath`
  volume or a `hostPort`. Each pod drops all capabilities and adds back five:
  `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID` and `SETUID`. An official database
  image needs them to own its data directory and switch from root to its own
  user. No option adds another. Each pod forbids privilege escalation, uses the `RuntimeDefault` seccomp profile, mounts
  no service account token and gets no service links. The namespace enforces the
  `baseline` Pod Security Standard as a second check. Images may run as root.
- An endpoint is never a `NodePort`, `LoadBalancer`, `Ingress` or host port. sbx
  picks a free loopback port and starts the port-forward as its own process. The
  journal records it before it starts. The listener-ownership proof covers it,
  and the supervisor starts it again if it exits.
- A changed cluster identity blocks cleanup with `ENGINE_CHANGED`, as on Docker.
- `down` and `gc` reopen the cluster from the run journal alone, with the pinned
  `kubectl`.

**Limits.**

- **NetworkPolicy enforcement depends on the cluster's network plug-in.** sbx
  writes the policy for every run and cannot see whether it is enforced. Recent
  kind releases enforce it. On a plug-in that does not, pods of different runs
  can reach each other.
- **No outbound traffic. This differs from Docker.** On Docker a workload can
  reach the internet and the host. On a cluster that enforces the policy it can
  reach only the other workloads of its run, and DNS. A workload that downloads
  something at start, or calls an outside API, works on Docker and fails here.
  No setting opens it.
- **Images are local only.** Each pod uses `imagePullPolicy: Never`. An image that
  is not on every node fails with `IMAGE_NOT_LOCAL` and the command that loads
  it. A node lists a loaded image after a few seconds. A node that holds very
  many images lists only the largest.
- **No builds.** As on Docker, an image must exist before `up`.
- **TCP endpoints only.** A port-forward carries TCP. A plan with a UDP endpoint
  fails `validate` with `PROVIDER_CAPABILITY`.
- **Workload names are DNS labels.** A workload ID or alias with an uppercase
  letter, a dot or an underscore is refused, because the Service takes that name.
- **Few capabilities.** A workload that needs a capability outside the five
  above, such as binding a port below 1024 as a non-root user or `NET_RAW` for
  `ping`, will not work.
- **Health is a readiness probe only.** No liveness probe is set, so the cluster
  never restarts or kills a workload. sbx supervises it.
- **Cost.** Each API call starts `kubectl` once. A removal waits until the object
  is gone, so `down` takes several seconds.

## Approving a checkout family

Use an operator-controlled installation of `sbx` and a grant directory owned by
your account with mode 0700. Create `~/.sbx-grants` or provide an existing
absolute directory with `--grant-store`. Place both outside the primary checkout
and any linked-worktree roots you approve. The grant directory holds private
machine policy.

```sh
mkdir -m 700 "$HOME/.sbx-grants"
sbx trust review --tree "$checkout" \
  --linked-root "$worktree_parent" --exec-dir "$tool_bin"
sbx trust enroll --tree "$checkout" \
  --linked-root "$worktree_parent" --exec-dir "$tool_bin"
sbx trust check --tree "$checkout" --json
sbx trust revoke --tree "$checkout"
```

Use the same `--grant-store` override on trust commands and `up` when choosing
a different directory.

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
identity, and SHA-256. It also records the installed package digest, the
launcher identity, and the Node binary's identity and version. Changes to the
installed sources, schema, package metadata, documentation or bundled
dependencies require a new review. Enroll again after upgrading from an earlier
launcher. Routine edits to checkout files can use the existing grant.
Changes to reviewed capabilities such as images, mounts, command arguments,
typed input values, or writable paths require review when they leave its scope.
Image scope uses exact reference strings. Use a digest reference when approval
must select immutable image content.

The grant also records the provider behind each port the plan uses: `runtime`
for containers and `processes` for native programs. It records the provider's
type and version. A built-in provider has the package version. `trust review`
lists them under `providers`, with the instance this machine resolved:

```json
"providers": {
  "runtime": { "type": "docker", "version": "0.1.0-alpha.0", "instance": "docker-local" },
  "processes": { "type": "native", "version": "0.1.0-alpha.0", "instance": "native" }
}
```

`up` and `trust check` fail with `TRUST_PROVIDER` when the resolved type or
version differs from the grant. Review and enroll again to accept it. The
instance name and its socket path are facts about one machine. They are shown
and not pinned, so the same grant fits a machine that names its engine
differently. The trust commands resolve providers from the settings files and
`--profile`. A grant made before providers were recorded has no `providers`
field. It stands for the built-in `docker` and `native` types. New reviews of
an unchanged plan get a new review ID, because the grant now holds this field.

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

### Suggestions from an agent

sbx can ask an AI agent to read a repo's docs and suggest facts. This is
optional and off by default. Without it, detection never starts or contacts an
agent.

Turn it on in machine or private settings. A repo cannot: `ai` in the repo's
`.sbx/config.yaml` fails with `SETTINGS_SCOPE`.

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
ai:
  agent:
    type: acp                                  # or none, the default
    command: [/usr/local/bin/my-agent, --acp]  # absolute path, outside the tree
    allow: [docs/**]                           # optional: more files it may see
```

Then ask for suggestions:

```sh
sbx detect --suggest
sbx detect --suggest --suggest-file 'docs/setup.md'
```

`--suggest` is the only way an agent is contacted. The agent is any program
that speaks the [Agent Client Protocol](https://agentclientprotocol.com),
version 1, on its stdio. sbx is the client.

**What the agent sees.** Only the text of the files you allow. By default that
is `README.md` and `CONTRIBUTING.md` at the root of the tree. `allow` in
machine or private settings and `--suggest-file` add patterns in `.gitignore`
syntax. The core reads the files. The skip rules of detection still apply, so
a secret file, a file that `.gitignore` hides or a link is never sent, whatever
the patterns say. At most 8 files are sent, 32 KiB of each and 96 KiB in all.
The agent gets no path to the repo.

**What the agent can do.** Answer with text. sbx starts it like a plug-in: no
shell, a fixed small environment, an empty private directory, its own process
group, bounded output and a time limit of 60 seconds. sbx tells it that the
client has no file system and no terminal. If the agent asks to read or write
a file or to run a terminal, sbx answers with an error. If it asks for
permission, sbx rejects the request. The report lists each refusal under
`agent.refused`. A real agent that needs credentials needs a wrapper script
that the machine owns.

**What comes back.** sbx takes one JSON block from the reply and checks each
fact against the facts schema. Then, whatever the agent claimed:

- The tier is `suggested` and the detector is `agent`. An agent can't claim a
  higher tier.
- A fact must cite a file the agent was sent. Any other fact is dropped. The
  quote in the evidence is the cited line, taken by sbx.
- Values are redacted like any detector's. An environment fact holds a key
  name only.
- At most 50 facts are kept. An agent can't suggest an image, a build or a
  Compose file.

A suggested fact merges at the lowest tier. It never overrides a fact from a
file, it always carries `review: true`, and a person must accept it. This is
why an agent's facts are always suggestions: prose and a model's reading of it
are guesses, and a guess never runs unreviewed.

`sbx init --detect --suggest [--suggest-file <pattern>]...` asks the same
agent while it drafts. No suggestion becomes a line of the overlay. Each one is
a `# DECISION NEEDED (DETECT_SUGGESTED)` comment at the top of the draft and an
entry in `decisions`. To accept one, write it in the overlay yourself. Runtime
versions merge as they do for every tier: a suggested `20` agrees with a
`.nvmrc` that says `20.11.1` and changes nothing, and a suggested `18` is kept
under `overridden` and loses.

A reply that is malformed, too large, too slow or hostile gives a warning with
an `AGENT_` code and no facts. The warning names the settings line that bound
the agent. The rest of the report is unaffected.

With `--suggest`, the report gains an `agent` block:

```json
"agent": {
  "type": "acp",
  "tool": { "path": "/usr/local/bin/my-agent", "sha256": "…" },
  "files": [{ "file": "README.md", "bytes": 1840, "truncated": false }],
  "facts": 3,
  "refused": [{ "method": "fs/read_text_file", "count": 1 }]
}
```

The program is hashed before each use, and `tool` records its real path and
SHA-256.

## Plug-ins

A plug-in is a separate program that fills one port. sbx starts it, sends it
JSON-RPC 2.0 requests on stdin and reads its answers on stdout. The core asks
and the plug-in answers. Only the core reads the repo, writes the journal,
talks to Docker and decides what is trusted.

### Plug-in kinds

Every port is open to plug-ins. The manifest's `kind` names the port.

| Kind | Port | Calls | How it is selected |
| --- | --- | --- | --- |
| `reader` | Source reader | `read` | `source: {kind: plugin, reader: <name>}` in the overlay |
| `recipe-pack` | Recipes | `recipes` | Every installed pack that passed its test is asked. Repo recipes beat pack recipes, and pack recipes beat built-in ones. |
| `runtime` | Runtime | `identify`, `plan`, `create`, `inspect`, `remove`, and optionally `image`, `start`, `state`, `exec`, `logs`, `find` | `bindings.runtime: <name>` in settings |
| `seeder` | Seeder | `seed` | `seed.seeder: <name>` on a job, or `seeder` in a recipe |
| `evidence` | Ownership evidence | `listeners` | `bindings.evidence: <name>` in settings |
| `check` | Check runner | `check` | `runner: <name>` on an HTTP check |
| `image` | Image source | `resolve`, and optionally `build` | `imageSource: <name>` on a container in the overlay |

A plug-in receives data and returns data. The core checks every reply against
[the protocol schema](schema/plugin-protocol-v1.json) and keeps each safety
decision itself.

| Kind | A plug-in may | A plug-in may not |
| --- | --- | --- |
| `reader` | Turn the text of the files its manifest lists into workload rows. | Open a file or see a path. The core reads the files inside the tree, with a size limit. |
| `recipe-pack` | Return up to 64 recipes of 64 KiB each. | Return anything but recipe data. Each recipe must match the recipe schema, so it holds no command and no file path. A pack cannot override a repo recipe. |
| `runtime` | Create, inspect and remove objects on its engine when the core asks. | Choose names or marks, or decide what a run owns. See the runtime rules below. |
| `seeder` | Build the argv for a database client and read that client's output. | Run anything or reach the database. The core runs each argv through its own `execute` and keeps table order, row limits, deadlines, cancellation and the report. A reply may hold counts and error codes but no row values. |
| `evidence` | Report which processes listen on a port, and the guard's parent and group. | Say that a listener is owned. The core decides from the reply. A timeout, an error, an incomplete reply or an extra field leaves the answer unknown, and unknown is not owned. |
| `check` | Judge a response: `passed`, and a `CHECK_` code when it failed. | Make a request or see a URL, a header, a cookie or the environment. The core makes the request and sends the check ID, the status and at most 256 KiB of body. Any other reply fails the check with `CHECK_RUNNER`. |
| `image` | Name the exact ID of an image, and pull or build it when its manifest says so and the grant approved it. | Start a workload, choose the build context or vouch for its own answer. The core copies the context, checks the grant and looks every ID up on the engine. |

The runtime rules:

- The core sends `plan` with neutral requests: a network, a volume or a
  workload, each with its name and ownership marks. The plug-in answers one
  intent for each, in its engine's own terms. An intent is data. The core
  refuses one for another engine, kind or name.
- A request with `engineOptions` or with an endpoint off `127.0.0.1` is
  refused before the plug-in sees it. A runtime plug-in takes no engine options.
- The core writes the intent to the journal before it sends `create`. It sends
  only an intent the plug-in planned, unchanged.
- After `create` the core inspects the object. The object must carry the run's
  exact marks, or the run stops with `OWNERSHIP_MISMATCH`.
- The core inspects again before `start`, `state`, `exec`, `logs` and
  `remove`. It acts only on the exact ID with the exact marks.
- Each object `find` returns must carry every mark the core asked for.
- A port published on any address but `127.0.0.1` fails with
  `ENGINE_PUBLICATION`.
- `identify` must answer `<plug-in name>:<engine id>`. The journal records it,
  and cleanup refuses another engine.
- A plug-in that hangs or exits reads as an engine that cannot be reached
  (`ENGINE_UNAVAILABLE`). The next call starts the plug-in again, so cleanup is
  still attempted.
- A runtime manifest lists its `capabilities`, as a built-in runtime does.

Only machine or private settings can bind `runtime` or `evidence` to a
plug-in. A checkout can ask but cannot grant: a binding in the repo's
`.sbx/config.yaml` that names a plug-in fails with `PLUGIN_BINDING`.
`sbx providers ls` lists installed plug-ins among each port's types, and
`trust review` shows the bound one.

A check plug-in joins the check runner registry beside `http` and `command`.
The checks stage picks it by the check's `runner`.

### Writing a reader

A plug-in is a directory with an `sbx-plugin.yaml` manifest at its top. The
schema is [`schema/plugin-v1alpha1.json`](schema/plugin-v1alpha1.json).

```yaml
# procfile-reader/sbx-plugin.yaml
apiVersion: sbx.plugin/v1alpha1
name: procfile-reader
kind: reader
version: 0.1.0
command: [node, main.js]
reads: [Procfile]
```

| Field | Meaning |
| --- | --- |
| `name` | The plug-in's name and the provider type it registers. Lowercase letters, digits and hyphens. |
| `kind` | The port it fills. Only `reader` can be installed today. |
| `version` | The plug-in's own version, as `major.minor.patch`. |
| `protocolVersion` | Optional. The protocol it speaks. Defaults to 1, the only version. |
| `command` | The argv that starts it. No shell runs it and `PATH` is not searched. The first word is a file inside the plug-in directory. The word `node` stands for the Node.js that runs sbx, and the next word is then a script inside the plug-in directory. |
| `reads` | What a reader needs: up to 16 literal file paths, relative to the tree root. Environment files and Git metadata are refused. |

The program answers two calls. The core reads each file in `reads` itself and
sends the text, so a reader never gets a file path.

```js
// procfile-reader/main.js
import { createInterface } from 'node:readline';
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: 1, name: 'procfile-reader', methods: ['read'] } });
  }
  if (method === 'read') {
    const workloads = params.files.Procfile.split('\n').filter(Boolean).map((row, i) => {
      const [name, ...rest] = row.split(':');
      return { id: name.trim(), role: 'service', argv: rest.join(':').trim().split(/\s+/),
        location: { file: 'Procfile', line: i + 1 } };
    });
    return send({ id, result: { workloads } });
  }
  send({ id, error: { code: -32601, message: 'Unknown method' } });
});
```

This example splits commands on spaces to stay short. A real reader would
handle quoting.

### The protocol

Each message is one line of JSON, ending in a newline. The exchange for the
reader above looks like this:

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"kind":"reader"}}
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"name":"procfile-reader","methods":["read"]}}
{"jsonrpc":"2.0","id":2,"method":"read","params":{"files":{"Procfile":"web: node server.js\n"}}}
{"jsonrpc":"2.0","id":2,"result":{"workloads":[{"id":"web","role":"service","argv":["node","server.js"],"location":{"file":"Procfile","line":1}}]}}
{"jsonrpc":"2.0","method":"shutdown"}
```

- `initialize` comes first. The reply names the protocol version, the plug-in
  and the methods it offers. A version other than 1 is an error, never a guess.
  The name must match the manifest, and the methods must cover the port.
- `read` carries `files`, a map from each path in `reads` that exists in the
  tree to its text. Each file is at most 512 KiB. The reply lists `workloads`.
  A row has an `id` and a `location` with `file` and `line`, and may have
  `role` (`service`), `argv`, `image` and a `column`. The file must be one the
  reader was sent.
- `shutdown` is a notification, so it has no `id` and gets no reply. sbx then
  closes stdin and the plug-in should exit.
- A plug-in only answers. A line that is not a response to a request the core
  made ends the session. To refuse a request, answer with a JSON-RPC `error`.

Every reply is checked against
[`schema/plugin-protocol-v1.json`](schema/plugin-protocol-v1.json) before the
core uses it. A reply with an unknown field is refused. A reader's rows then
get the same shape check as the built-in readers.

A plug-in runs with these limits:

| Limit | Value |
| --- | --- |
| Time to answer `initialize` | 5 seconds |
| Time to answer any other call | 10 seconds |
| Time to exit after `shutdown` | 1 second |
| One reply line | 1 MiB |
| All stdout in one session | 8 MiB |
| stderr kept | 64 KiB. The rest is read and dropped. stderr is never parsed. |
| Plug-in directory | 512 files, 16 MiB, 8 levels deep, regular files only |

The process gets a fixed environment (`PATH=/usr/bin:/bin`, `LANG=C`, and
`HOME` and `TMPDIR` set to its working directory) and nothing from your shell.
Its working directory is a new, empty, private directory, which sbx removes
afterwards. It runs in its own process group. When the session ends for any
reason, sbx kills the whole group. A plug-in that hangs, crashes or breaks a
limit fails its step with one of these codes, and cleanup still runs.

| Code | Cause |
| --- | --- |
| `PLUGIN_TIMEOUT` | No answer in time. |
| `PLUGIN_PROTOCOL` | A line that is not JSON, not a response, or answers no request. A missing port method. |
| `PLUGIN_VERSION` | Another protocol version, in the manifest or in `initialize`. |
| `PLUGIN_RESPONSE` | A reply that does not match its schema or its request. |
| `PLUGIN_ERROR` | The plug-in answered with a JSON-RPC error. |
| `PLUGIN_LIMIT` | A reply line or the total output is too large. |
| `PLUGIN_EXITED` | The plug-in exited before sbx closed it. |
| `PLUGIN_START` | The program could not be started. |
| `PLUGIN_ABORTED` | The command was cancelled. |
| `PLUGIN_CHANGED` | The installed files differ from the install record. |
| `PLUGIN_INVALID` | The directory or manifest breaks a rule above. |
| `PLUGIN_UNTESTED` | `plugin test` has not passed for the installed files. |
| `PLUGIN_BINDING` | Shared repo settings tried to bind a port to a plug-in. |
| `CHECK_RUNNER` | A check runner failed or gave an answer that is not pass or fail with a code. |
| `PLUGIN_UNSUPPORTED` | The kind has no port open to plug-ins yet. |
| `PLUGIN_NOT_INSTALLED`, `PLUGIN_EXISTS`, `PLUGIN_STORE` | The store has no such plug-in, already has one by that name, or is not a safe directory. |
| `TRUST_PLUGIN` | The installed version is not the one the grant approved. |

A plug-in is not confined by the operating system. It runs as your user, like
a native workload. Read a plug-in before you add it.

### Installing and using a plug-in

```sh
sbx plugin add ./procfile-reader     # copies it and records its version and SHA-256
sbx plugin ls
sbx plugin test procfile-reader      # runs the conformance checks and records a pass
sbx plugin remove procfile-reader
```

Only the machine installs a plug-in. `plugin add` copies the directory into
the plug-in store, which is `~/.config/sbx/plugins` or
`$XDG_CONFIG_HOME/sbx/plugins`. Pass `--plugin-store <directory>` to use
another store, on the plug-in commands and on `plan`, `validate`, `init`,
`doctor`, `trust` and `up`. The store must be writable by you alone and must
sit outside the checkout. Adding a name that is already installed is refused,
so remove the old version first.

`plugin add` records one SHA-256 over the whole directory: every directory
name and every file's path, mode and bytes. sbx hashes the installed copy
again before every start. If any file differs, the plug-in does not start and
the command fails with `PLUGIN_CHANGED`.

### The conformance gate

A plug-in cannot be used until `sbx plugin test <name>` has passed.

`plugin test` checks the hash, starts the plug-in, completes `initialize`,
sends an unknown method and expects an error, and expects a clean exit after
`shutdown`. Then it runs the port's conformance checks. These are the checks
the built-in providers pass, from `src/conformance/`. Each result has an ID
that starts with `conformance/`. It exits 1 when a check fails.

When every check passes, sbx writes `<name>.tested.json` in the plug-in store.
The record holds the plug-in's version, its directory SHA-256 and the suite
version. The result then says `"selectable": true`.

A plug-in with no record for its current hash and the current suite version is
refused with `PLUGIN_UNTESTED`. An untested recipe pack is not asked at all.
`plugin ls` shows `"tested": true` for a plug-in with a current record.
`plugin remove` deletes the record, and `plugin add` starts without one. So
a changed plug-in must be added again, tested again and reviewed again.

Some checks need things `plugin test` does not have. The result lists them
under `skipped`, in plain words:

- `reader`: sample trees and malformed files. The core opens the files, so a
  reader never sees them.
- `runtime`: the workload lifecycle, crash recovery and loopback connections.
  They need an image on a real engine. `plugin test` plans, creates, finds and
  removes a network, and checks that unsafe workload requests are refused. Run the full suite from `test/conformance/runtime.js` against your
  engine before you rely on it.
- `seeder`: table order, limits, the report and cancellation. The core runs
  those steps for every seeder.
- `check`: the request and its timeout. The core makes every request.

### Image sources

By default sbx uses the `preloaded` image source. It never pulls and never
builds: the image must already be on the engine. An `image` plug-in is another
source. A container picks one by name:

```yaml
apiVersion: sandbox/v1alpha1
source: {kind: overlay}
services:
  web: {run: container, workload: {image: "web:dev"}, imageSource: buildpack-image}
```

`image` is the reference the source is asked for. A workload with
`imageSource` takes no `build` and no `mount`, in `sandbox/v1alpha1` and
`sandbox/v1alpha2` alike. The plan refuses either mix with
`INVALID_RUNNER_FIELD`. `imageSource: preloaded` is the default and
changes nothing.

The manifest of an image plug-in lists what it does beyond a lookup:
`capabilities: [pull]`, `[build]` or neither. Both need network access.

**A pull or a build needs approval.** `trust review` shows one `imageSource`
row for each workload that uses such a source:

```json
{ "kind": "imageSource", "id": "web",
  "scope": { "source": "buildpack-image", "version": "0.1.0", "sha256": "…",
             "capability": "build", "network": true, "context": "…" } }
```

The row names the plug-in by version and hash, the capability, that it
reaches the network and, for a build, the SHA-256 of the build context. A run
whose grant lacks that exact row stops with `TRUST_IMAGE_SOURCE` before the
plug-in starts. Nothing else implies the row: not `engineOptions`, and not a
setting in the repo. A change to a file in the context changes the digest, so
it needs a new review.

**The build context is a copy the core makes.** It holds the files detection
may read: no secret file, nothing `.gitignore` hides, no link and no
dependency or output folder such as `node_modules`, `vendor` or `dist`. The
limits are 4,096 files, 16 MiB for one file and 128 MiB in all. A tree past a
limit is refused (`IMAGE_CONTEXT_LIMIT`). The plug-in gets the copy's path and
never the repo's.

**The core verifies the answer.** The plug-in returns an image ID. sbx looks
that ID up on the engine of the run. If the engine does not hold exactly that
ID, the run stops with `IMAGE_UNVERIFIED`. The image's volumes come from the
engine, never from the plug-in.

**Options come from the machine.** A plug-in's options are the provider
instance named after it in machine or private settings, such as the path of a
builder. A repo cannot define an instance (`PROVIDER_LOCATION`), and an option
that points into the tree is refused (`IMAGE_SETTINGS`).

[`plugins/buildpack-image`](plugins/buildpack-image) is a reference image
source. It wraps a builder CLI that the machine configured, such as Cloud
Native Buildpacks `pack build` or Railpack, to build an app image with no
Dockerfile. It is in the repo and not in the npm package. It was tested with a
fake builder only and was not run against a real `pack` or Railpack.

### The reference plug-in

[`plugins/procfile-reader`](plugins/procfile-reader) is the reader shown
above, with its own README. It is in the repo and not in the npm package. Copy
it to start your own.

```sh
sbx plugin add ./plugins/procfile-reader
sbx plugin test procfile-reader
sbx plan --tree test/fixtures/procfile-app
```

A repo asks for a reader by name in its overlay. It cannot install one.

```yaml
apiVersion: sandbox/v1alpha1
source: { kind: plugin, reader: procfile-reader }
services:
  web: { run: native, argv: [node, server.js] }
```

If the machine has no reader by that name, planning stops with
`PLUGIN_NOT_INSTALLED`. If it has not passed `plugin test`, planning stops
with `PLUGIN_UNTESTED`. The rows a reader returns are inventory, like Compose
rows. They go through the same planner, approval and cleanup. The overlay
still decides how each workload runs, and a native workload still takes its
`argv` from the overlay.

### Plug-ins and trust

`trust review` lists each plug-in the plan uses as a `plugin` capability with
its kind, version and directory SHA-256, and for a reader the files it reads.
That covers the reader, each recipe pack, each seeder, check runner and image
source a plan names, and a runtime or evidence plug-in bound in settings. Enrollment pins
those values in the grant. Under `trust check` and `up`, sbx starts a plug-in
only when its installed version and hash match the grant. A different version
fails with `TRUST_PLUGIN` before the plug-in runs, and you review again.
`trust review` itself starts the installed reader, because the plan depends on
its rows. Grants for plans that use no plug-in are unchanged.

## Run journals and cleanup

The default run directory is `~/.sbx-runs`. An approved `up` creates it if
needed. To override the default, pass an existing absolute `--run-store`
directory with mode 0700 owned by your account. Keep the run store outside the
checkout and separate from the grant store. The supervisor records the store, run,
lifetime and resource identities before starting workloads. Each mutation locks
one run. The journal survives process exit and retains a record of successful
cleanup.

Each object is made in two steps. The engine first plans the request into an
intent: plain data that says exactly what it will create, in the engine's own
terms. For Docker that is the API request body. The journal stores the intent
before anything is created, then the exact ID that came back. Run values in an
intent, such as the environment and the command, are stored as SHA-256 digests,
so no generated value stays on disk. A journal written by an earlier version
has no intents and still cleans up the same way.

Run `up` in the foreground. It prints a versioned JSON result after startup,
with the run ID, revision, status, listener origins, workload endpoints and log path, then keeps
supervising the run. Use a second terminal to read status and logs or request
shutdown. Ctrl-C, an elapsed TTL, or an enabled tree-disappearance policy also
drains the run.

```sh
sbx up --tree "$checkout"
# In a second terminal, using the same tree and run store
sbx ls --tree "$checkout"
sbx status --tree "$checkout"
sbx status --watch --tree "$checkout"
sbx check --tree "$checkout"
sbx logs "$run_id" --tree "$checkout"
sbx down --tree "$checkout"
sbx gc --tree "$checkout"
sbx gc --apply --tree "$checkout"
```

`status`, `check` and `down` select the tree's sole active run when the ID is
omitted. If several runs match, use `ls` to find the opaque run ID and supply
it. An explicit ID also selects retained journal records.
`ls --all` lists the selected store. Status becomes `unknown` when the latest
readiness evidence expires. The `pending` field of `ls` lists the IDs of runs
whose cleanup did not finish. They stay `stopping` until `down` or `gc --apply`
completes it. Logs capture bounded native output and recent
container output when the engine logging driver supports reading it.
`down` and `gc` read the journal directly, so they also work after an overlay
edit or grant revocation. Use the recorded canonical tree path if the tree has
vanished. GC previews eligible runs by default and rechecks eligibility under
the run lock for `--apply`. Unreachable engines leave cleanup pending.

**Cleanup follows the journal, not today's settings.** At `up` the journal
records the provider behind each port: the instance name, type, version and the
options that reach it on this machine, such as the socket path. It also records
the engine identity. `down` and `gc` reopen that provider from the record. They
don't need the tree, the settings files or `--docker-socket`, and changing your
bindings can't strand a run. Before anything is removed, the engine must report
the recorded identity. If it doesn't, nothing is removed, the run reports
`ENGINE_CHANGED` and its record stays. A record whose provider type is no longer
installed fails with `PROVIDER_UNKNOWN` and also stays. `--docker-socket` still
works as an explicit override, and the identity check applies to it too. A run
recorded before this field existed has no provider in its journal. For it,
`down` and `gc` use `--docker-socket` or the machine and private settings, as
before. The machine's settings files must still parse.

A create that Docker refuses with a client error is dropped from the journal.
If no reply reached the journal, or the engine failed, the object may exist.
Each intent is written with its own ownership marks: store, run, generation and
object. Cleanup asks the engine for objects of that kind with exactly those
marks. One exact match is adopted into the journal and removed like any
recorded object. No match closes the intent, but only in a later command, since
the command that sent the create may still have it in flight. Any other answer
stays `CREATION_UNCERTAIN` and nothing is touched. This lookup is used for
nothing else. sbx never searches an engine for objects to remove. An engine
with no such lookup reports the intent on every pass and leaves the object
alone. Container and network cleanup use full
Docker IDs. Docker uses `Name` as the local volume key. The supervisor allocates
an opaque key and verifies the returned key, creation time and ownership labels
before removal. Docker exposes inspection and deletion as separate operations.
[Docker Engine API](https://docs.docker.com/reference/api/engine/version/v1.48/)

Each run from `up` also writes `<run-store>/<run-id>.events.jsonl` beside its
log. The file is private to your account and holds one JSON event per line.
Every event has `at`, `run`, `generation` and `type`. The types are:

- `status`: a state change, with `from`, `to`, `reason` and `step`.
- `probe`: a readiness result, with `step`, `outcome` and `code`.
- `build`: a build batch `start` or `finish`, with `builds`, `outcome` and `code`.
- `job`: a job `start` or `finish`, with `job`, `status`, `exitCode` and `code`.
- `seed`: the same for a seed job, with a count of `tables` for each outcome.
- `check`: a check batch, with each check's `id`, `status` and `code`.

Events carry IDs, states and codes. They never carry environment values,
arguments, URLs, passwords or response bodies. The file stops at 256 KiB and
then ends with one `truncated` line. Like the log, it is kept with the journal
after cleanup. A run changes state only along one table of allowed moves. A
`stopped` run never changes again, and a `failed` run can only be cleaned up.

`sbx status` prints one JSON document for the chosen run. `run` is the stored
record summary, as `ls` shows it. `live` says whether the run's supervisor
answered. When it did, `supervisor` holds its current `state`, `reason`,
`step`, `generation`, `observedAt`, `buildGeneration`, `jobs` and `workloads`.
The answer carries no environment values, passwords or URLs. A supervisor
that does not answer within two seconds counts as not live.

`sbx status --watch` prints the run's events as JSON lines. It prints the
events already in the file, then each new one. It ends when the run is
`stopped` or `failed`, or on Ctrl-C, and exits 0. It reads the events file and
the journal only, so it never waits on the supervisor. It accepts the file
only as a private regular file owned by your account and never follows a
link. It reads no further than the 256 KiB limit and prints the `truncated`
line when there is one. A run that never reaches a final state keeps the
watch open until Ctrl-C.

A live supervisor opens a private control endpoint on loopback. It takes
three requests: `check` runs the check batch, `status` returns the summary
above, and `drain` asks the run to stop. The key is in the run's private work
directory. Each request and reply carries a proof made with that key, and a
proof for one request does not pass for another. Requests have no body. A
request is used once and expires after 15 seconds. The supervisor answers an
authenticated request of any other type with `CONTROL_REQUEST`, and gives
every unauthenticated request the same empty refusal.

`sbx down` tries three things in order:

1. It takes the run lock and cleans up from the journal. This works when no
   supervisor is running.
2. If a supervisor holds the lock, it sends `drain`. The supervisor replies
   that it accepted, then stops the run as it does on Ctrl-C.
3. If the endpoint is absent, does not reply within two seconds, or fails
   authentication, it writes the stop file that the supervisor also watches.

After step 2 or 3, `down` waits up to 20 seconds in total for the lock, then
confirms cleanup from the journal.

For container workloads, pass the local Docker Unix socket to `up` and cleanup,
or bind a Docker or Podman instance in settings.
The runtime uses preloaded Linux images, a run-owned bridge, named volumes and
engine-assigned publications on `127.0.0.1`. Compose healthchecks use an explicit
`CMD` argv list. Container image builds and pulls are unavailable here.
[Docker port publishing](https://docs.docker.com/engine/network/port-publishing/)

Commands write versioned JSON results to stdout and JSON errors to stderr.
Progress and operator prompts go to stderr. Exit 0 indicates success, 1
indicates an operational or check failure, and 2 indicates invalid input,
configuration or missing approval.

Native workloads on macOS and Linux get a private home and temporary directory,
declared environment values, and approved executable paths. Run native programs
in the foreground so their descendants stay in the supervised process group.
Configure the app to bind to `127.0.0.1` and its automatically assigned port
using `SBX_HOST`, `SBX_PORT`, or typed arguments such as
`${services.dial.hostPort}`. Exit 98 after a bind collision to request a retry
with a fresh port. HTTP readiness uses the app's ordinary response status.
TCP readiness opens a connection without expecting a greeting.

The supervisor verifies that each listening socket that could accept
connections on the assigned loopback address and port is held by the workload or a descendant in its
supervised process group. The check includes wildcard and potentially
dual-stack sockets and multiple listeners using the same port. Readiness at
startup and every `sbx check` do not reuse an earlier result; they make a new
observation or join one already running. While the run serves,
supervision renews it about once a second, and the gateway forwards on a
success no more than two seconds old, because one lookup takes far longer
than a request. Missing or foreign listeners make the run degraded. Unreadable evidence
makes it unknown. Both fail with `ENDPOINT_OWNERSHIP`. The gateway rejects the
request or WebSocket upgrade with HTTP 503 and `X-Sbx-Error-Code`. Linux needs
readable IPv4 and IPv6 TCP tables and process information in procfs. macOS
uses the system `nettop` and `lsof` tools.

This is an operating-system snapshot. A listener that is replaced can receive
forwarded requests for up to two seconds, until the next observation, and
existing streams can outlive their listener.
The check does not authenticate application content, establish exclusive
custody of a socket descriptor shared between processes, or limit where
native programs can bind. Use application authentication where needed.
Cleanup uses the supervisor’s process handles independently of these lookups.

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
each output as a whole, including anything saved into it during a build.
Preflight refuses an output that contains a build input or directory, watched
path, overlay, Compose file, environment file, declared file input or listener
TLS file. An abrupt
interruption can leave partial in-place outputs. Cleanup reports the private
backup path when recovery is pending. A changed plan takes effect on a new
run.

## Loopback gateway and checks

A listener gets an assigned port on `127.0.0.1` and keeps it across workload
reloads. Declare routes in the overlay. Exact matches win, followed by the
longest matching segment prefix. A prefix can be stripped without changing the
query string. Use `reject` for a local status response or `websocket: true` to
allow an HTTP/1.1 upgrade. A native target must pass an HTTP readiness probe
and the listener ownership check. A container target needs one published TCP
port. The gateway supplies `X-Sbx-Run-Id` and `X-Sbx-Run-Generation` on
verified responses.

```yaml
instance:
  listeners:
    panel: {}
routes:
  dial:
    listener: panel
    match: {kind: prefix, path: /dial}
    stripPrefix: true
    target: dial
checks:
  ready:
    url: "${listeners.panel.origin}/dial/ready"
    status: 200
    bodyIncludes: dial
```

For HTTPS, set `tls: {cert: cert.pem, key: key.pem, ca: ca.pem}` on the
listener. The paths must refer to files inside the checkout. Alternatively,
approve a `tls.provider` argv command with
`output: {cert: file, key: file, ca: file}`. The command writes the PEM files
inside `SBX_TLS_DIR` and writes an object with those three relative paths to
`SBX_TLS_OUTPUT`. The supervisor verifies the certificate and its name against
the supplied CA before advertising the listener. HTTPS negotiates HTTP/2 or
HTTP/1.1 and forwards via HTTP/1.1. The CA is passed explicitly to the built-in
HTTPS client. For another client, supply the CA through that client's verified
TLS configuration.

Without `hostLabel`, the certificate needs an IP SAN for `127.0.0.1`.
With `hostLabel: panel`, the origin uses
`<run-generation>.panel.localhost`, so a DNS SAN for `*.panel.localhost`
covers newly assigned names and keeps browser cookies separate across runs.
The host label and port must match the request authority. A WebSocket
`Origin` header, when present, must match the listener origin. Keep certificate
files and declared file inputs outside build outputs.

`sbx check` runs the chosen live run's approved checks and reports each result
separately from readiness. HTTP checks require a managed listener or service
origin. They verify the gateway's run ID and generation or the service's
endpoint ownership, default to GET and status 200,
and accept an optional `bodyIncludes` assertion over a response of up to 1 MiB.
HTTP status and assertion results are reported without response bodies. Use a
bounded argv check with `authenticated: true` and declared environment bindings
for scenarios that need synthetic credentials. Declare `mutating: true` for
mutating checks. Argv checks run in the checkout with the run's isolated home
and private temp directory. An argv check can compare the response's run ID
with `SBX_RUN_ID`. Each check defaults to five seconds with a 30-second
maximum. A batch permits up to 32 checks and has a 60-second deadline.

For fixture data, declare a native workload's typed output with
`from: "${fixture.pass}"`. The workload writes a JSON object with a
`pass` field to `SBX_FIXTURE_EXPORTS` in its private launch directory.
Publish it atomically before readiness succeeds. An output of type `file`
must identify an existing file relative to that directory. Consumers can
reference the output as `${services.issuer.outputs.pass}`, including through
a logical fake that selects the issuer as its replacement. Mark sensitive
outputs with `sensitive: true`. The run log omits output from the publisher and
commands that receive sensitive outputs.

`npm test` skips Docker by default. To run the integration test with
`busybox:1.37` already loaded locally, use Docker Engine 28+ or Docker Desktop
with Engine 28+. The Docker test defaults to `/var/run/docker.sock`. For
Docker Desktop on macOS, the per-user socket can be selected explicitly.

```sh
SBX_TEST_DOCKER=1 node --test test/docker.test.js
# With an explicitly selected Docker Desktop socket
SBX_TEST_DOCKER=1 SBX_TEST_DOCKER_SOCKET="$HOME/.docker/run/docker.sock" node --test test/docker.test.js
```

Podman has the same opt-in tests. Run them on Linux, beside the service, with
`busybox:1.37` already pulled:

```sh
SBX_TEST_PODMAN=1 SBX_TEST_PODMAN_SOCKET="$XDG_RUNTIME_DIR/podman/podman.sock" \
  node --test test/conformance.test.js test/podman.test.js
```

`npm test` skips Kubernetes too. To run the cluster tests, name a local cluster
that has `busybox:1.37` loaded on its nodes:

```sh
SBX_TEST_KUBERNETES=1 SBX_TEST_KUBECTL=/usr/local/bin/kubectl SBX_TEST_KUBE_CONTEXT=kind-sbx \
  node --test test/kubernetes.test.js test/conformance.test.js
# SBX_TEST_KUBECONFIG=/abs/kubeconfig selects a kubeconfig other than ~/.kube/config
```

The opt-in test uses the preloaded image, checks the gateway and the direct
publication, and prints the IDs it creates and verifies removed. The gateway
tests use the `openssl` executable to generate a temporary CA and key and pass
the CA explicitly to test clients.

## Seed Postgres and create test logins

Start a fresh Postgres container in the run and have your app run its
migrations first. Add this to the overlay, substituting your existing
database workload and migration job IDs. The database role must be able
to connect without a password over the container's local socket.

```yaml
identities:
  lark: {}

jobs:
  populate:
    stage: beforeReady
    needs: [migrate]
    seed:
      database: kiln
      user: wren
      name: shale
      schemas: [public]
      seed: 1
      rows: 10
      tables:
        public.ledger: { skip: "The audit collector owns this table" }
        public.accounts: { app: true }
        public.folios: { rows: 25 }
  create-login:
    stage: afterReady
    needs: [populate]
    argv: [node, scripts/create-test-login.js]
    environment:
      LOGIN: "${identities.lark.username}"
      LOGIN_EMAIL: "${identities.lark.email}"
      LOGIN_PASSWORD: "${identities.lark.password}"
```

The app's `create-test-login.js` job stores the password using the app's
own password handling. The same references work in a service's `addEnv`
or environment bindings and an argv check's `environment`. Identity IDs
use up to 48 ASCII letters, digits, underscores or hyphens and start with
a letter or digit. The username is the ID, the email ends in
`@example.test`, and a new random password is generated for every run.
Use `sbx logins <run-id> --tree <directory>` to view the run's logins.
Pass `--run-store` if you used a custom store. Cleanup removes the
credentials.

Review and approve the seed job as part of `sbx trust review` and enrollment.
`sbx up --seed 42` changes the generated data without a new grant. Defaults
are seed 1, schema `public` and 10 rows per table. A seed job has a
1,000-row limit per table, a 10,000-row limit overall, a 256-table catalog
limit, a 96 KiB limit per SQL command, and a 120-second default deadline
that `timeoutMs` can raise to 600 seconds. A statement waits at most 5
seconds for a lock, so a table your running app holds is reported as refused. A job that finds no table in its
schemas fails with `SEED_NO_TABLES`; check that it runs after the migration.
The `seeds` field in the `up` output and run record
shows what was seeded, skipped, or left to the app. A table with existing
rows is left alone and its keys are available for references. An explicit
row count that cannot be filled fails the job unless `onFailure: warn`
is set. An unrecognized table override is a job error.

The generator targets ordinary Postgres columns and keys. Generated numbers
are positive. Each insert runs with `search_path` set to the table's schema
and then `public`, so triggers can use unqualified names. Database
defaults such as `now()`, identity and sequence values, generated columns,
and data supplied by the app can vary between runs. Test passwords always
vary. Foreign tables and partition trees containing them are skipped.
Partition children are populated through their eligible parent only. A
table override on a child prevents seeding through its parent.
Arrays receive empty values. System schemas, views, arbitrary custom types,
expression and partial unique indexes, arbitrary CHECK and exclusion constraints, and required foreign-key cycles
are outside the generator's support. PostgreSQL can still refuse a table
and the report records the refusal without row values.

The image must provide `psql`, and PostgreSQL must accept a passwordless
local connection over `/var/run/postgresql` on port 5432. The job reports
`SEED_PSQL_UNAVAILABLE` or `SEED_PASSWORD_REQUIRED` when those prerequisites
are missing. The seeder uses
the database container started by the run. Remote servers and cloning an
existing database are outside its scope.

### Seed MySQL, MariaDB or SQLite

The plan chooses one seeder for each seed job and records it as `seeder` in
the job. It takes `seed.seeder` from the overlay when that is set. Otherwise
it takes the `seeder` of the recipe that matches the database workload's
image, and repo recipes count. Otherwise it uses `postgres`. An unknown name
fails planning with `PROVIDER_UNKNOWN`. The seeder is part of the reviewed
seed capability, so a different seeder needs a new grant. Grants made before
the plan recorded the seeder need one new review.

| Seeder | Chosen for | Seed block | Default `schemas` |
| --- | --- | --- | --- |
| `postgres` | `postgres` images, and when nothing else applies | `user`, `name` | `public` |
| `mysql` | `mysql` and `mariadb` images | `user`, `name` | the `name` database |
| `sqlite` | `seeder: sqlite` only | `file` | `main` |

The row limits, the 96 KiB statement limit, the deadline, the 5-second lock
wait, the table rules and the report are the same for every seeder.

```yaml
jobs:
  populate:
    stage: beforeReady
    needs: [migrate]
    seed:
      database: kiln        # a mysql or mariadb image
      user: root
      name: shale
  fill:
    stage: beforeReady
    needs: [migrate]
    seed:
      database: disk        # any container with the file and sqlite3
      seeder: sqlite
      file: /data/app.db
```

**MySQL and MariaDB.** A schema is a database. `schemas` defaults to the
`name` database and may list others the user can read. Table rules use
`<database>.<table>`. The image must provide `mysql` or `mariadb` and `/bin/sh`.
The client connects over the socket at `/var/run/mysqld/mysqld.sock` and reads
no option file. The official images set a password for every account. The
seeder takes it inside the container from the image's own environment:
`MYSQL_ROOT_PASSWORD` or `MARIADB_ROOT_PASSWORD` for `root`, and
`MYSQL_PASSWORD` or `MARIADB_PASSWORD` for any other user. The password never
enters the plan, the run record or a command line, and the overlay cannot
set it. A user that logs in over the socket without a password also works.
A failed login is `SEED_PASSWORD_REQUIRED`. A missing client is
`SEED_CLIENT_UNAVAILABLE`. `*_ROOT_PASSWORD_FILE` is not read.

Each table is written under `LOCK TABLES ... WRITE` in one transaction that
first checks that the table is still empty and was not created again. Every
`TINYINT` column gets 0 or 1. `TIMESTAMP` values stay before 2038. `SET`
columns get one label. `YEAR`, spatial and other unlisted types are
unsupported, so a required column of such a type skips the table with
`SEED_TYPE_UNSUPPORTED`. A table or column name that holds a backslash is
skipped with `SEED_INVALID_VALUE`. Prefix and expression unique indexes are
left to the database. The report gives the SQLSTATE of a refusal and no
constraint name.

**SQLite.** The database is a file in a container, so `database` names the
container workload that holds it and `file` gives its absolute path there.
`file` replaces `user`, `name` and `schemas`. The image must provide `sqlite3`
3.37 or newer. The file must exist; the seeder never creates it. The only
schema is `main`, and table rules use `main.<table>`. Each table is written
in a `BEGIN IMMEDIATE` transaction with foreign keys enforced. Declared types
map by SQLite's affinity rules, after the common names `BOOLEAN`, `DATE`,
`TIME`, `DATETIME`, `TIMESTAMP`, `UUID` and `JSON`. A column without a type
gets text. An `INTEGER PRIMARY KEY` is left to SQLite. Virtual tables and
their shadow tables are skipped with `SEED_FOREIGN_TABLE`. A refusal is
reported as SQLSTATE `23000` for a constraint and `HYT00` for a locked
database. SQLite has no statement timeout, so the job deadline ends a slow
statement.

Run engine-independent tests with `npm test`. On an explicitly accepted
local Docker socket with the test images already loaded, run the opt-in
Docker tests with:

```sh
SBX_TEST_DOCKER=1 SBX_TEST_DOCKER_SOCKET=/var/run/docker.sock \
  node --test test/docker.test.js test/seed.test.js test/seeders.test.js
```

The seeder tests use `mysql:8.4`, `mariadb:11.8` and `keinos/sqlite3:latest`.
`SBX_TEST_MYSQL_IMAGE`, `SBX_TEST_MARIADB_IMAGE` and `SBX_TEST_SQLITE_IMAGE`
name other loaded images.
