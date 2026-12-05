# Build the first installable alpha

Work from [SPEC.md](SPEC.md) and public references. Build locally. Use original code, tests and invented fixtures only. Keep the alpha release directory outside test workspaces. Repository creation and registry publication are separate owner decisions. This phase produces a local artifact and does not depend on either action.

Each task fits one implementation session. Write the listed tests first and record the expected failing result. End the session with the focused command, real exit code and the evidence named below. Choose an independent source layout as part of the first task.

## 1. Establish the package and source-neutral reader

- **Write first.** Tests for an explicit directory from an unrelated working directory, plain-directory and Git-worktree detection, ambiguous Compose discovery, anchor merging, env-map/list forms, unsupported composition and a secret-file tripwire.
- **Ship.** npm/bin scaffold, locked tooling and a static Compose reader. Include one small synthetic fixture.
- **Accept and prove.** Inventory output shows source locations, conditions, graph and missing values. Compare expected rows and show the tripwire was untouched. No app, engine or network operation runs during discovery.

## 2. Make coverage and the default plan executable as data

- **Write first.** A missing service and an unknown env key in active, inactive, inherited and excluded cases. Add stale selector, conflict, dangling reference, cycle and unsafe attachment tests.
- **Ship.** Versioned schema, field validation, classifiers, typed references and `init`, `validate` and `plan --explain`. Create one synthetic image-backed app with a cache and no overlay, and a manifest-only native fixture.
- **Accept and prove.** Both fixture shapes compile to the same inventory interface. Mutations fail with a source location and no effects. Show a plan report with every decision and a default-case report with no overlay.

## 3. Enroll a checkout family for unattended use

- **Write first.** Two registered linked worktrees receive one grant. A copied checkout, escaped path, different binary, out-of-policy image and widened mount deny before the effect recorder sees an action.
- **Ship.** Operator review, enrollment and revoke commands, a machine-side grant check and a noninteractive CI interface.
- **Accept and prove.** Run the two worktree cases without a TTY. Save resolved capability summaries and denial codes. Include the same-user trust limit in the operator guide.

## 4. Journal a run and prove ownership on cleanup

- **Write first.** A fake-engine test for identical names in two stores, a stale lifetime, a crash around object creation, a changed engine, reused PID and expired state. Test GC preview and a second reconciliation after outage.
- **Ship.** Private run store, supervisor interface and Docker backend with local engine identity, run-owned network, volumes and loopback publishing. Give `down` and `gc` independent access to the run record.
- **Accept and prove.** Assert exact selected IDs, retained records, and zero foreign mutations. Run a small real-engine test which leaves a foreign sentinel alive and verifies the endpoint is loopback-only.

## 5. Run jobs, probe workloads and reload builds

- **Write first.** Job order, exit and startup failure, absent resource, endpoint tied to the wrong run, expired evidence, an edit during build, failed rebuild, and simultaneous runs in separate directories.
- **Ship.** Native process lifecycle, preflight and readiness, restart/build coordination, expiry and the core `up`, `ls`, `logs` results.
- **Accept and prove.** Show state and generation changes from a real child process, a failed build and recovery. Verify two working outputs survive changes in just one directory. Capture the failure exit, cleanup record and subsequent successful rerun.

## 6. Add the loopback gateway and bounded checks

- **Write first.** HTTP/2-to-HTTP/1.1, bad authority, exact/prefix routing, query preservation, body/event streaming, WebSocket upgrade, certificate mismatch and wrong-run check identity.
- **Ship.** Persistent loopback listener, operator-supplied TLS, HTTP and argv checks, and fixture endpoint/export wiring. A synthetic local issuer or token fixture can supply the signed-in check.
- **Accept and prove.** A real client sees the first event before the response closes. A browser exercises one WebSocket endpoint over trusted TLS. A test records anonymous refusal and signed-in success using only invented identities.

## 7. Package and test the installed CLI

- **Write first.** Pack-content test, offline local-install test, executable-name test and installed invocation from outside both fixtures. Ensure exit codes, JSON commands, `--tree` and usage docs match the spec.
- **Ship.** Bundle runtime dependencies, a versioned npm tarball, its SHA-256 and a short installation record. Include schema, user docs and license information. Test the packed command rather than a source-tree shim. Package build runs from the product checkout only.
- **Accept and prove.** On each host claimed for the alpha, install the exact tarball into a clean temporary prefix with scripts disabled and no registry access. Run `validate --tree <directory>`, `plan --tree <directory>`, `up --tree <directory>`, `check --tree <directory>` and `down --tree <directory>` using the installed executable against separately created fixture directories. Cover both a directory supplied without Git metadata and a linked worktree. Include artifact version, digest, install output and real test exits in the release handoff.

The exit deliverable is the tarball, digest and verification record. Manual script contents and registry tags are not inputs to the smoke test. Before any public release, review the artifact contents and license, settle the package name and open-source license, and get separate owner approval for registry publication.
