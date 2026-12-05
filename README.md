# sbx

Start a disposable development instance of an app from its own runtime files.
Early alpha: so far it only reads a Compose file. The name is provisional, the
package is private and no license is chosen yet
([#8](https://github.com/ryanhelms/sbx/issues/8)).

With Node.js 24, install locally and inspect the synthetic Compose fixture:

```sh
npm ci --ignore-scripts
npm test
./bin/sbx.js inventory --tree test/fixtures/observatory
```

`inventory` uses the current directory by default. `--tree` selects the exact
root, and `--compose <file>` explicitly selects one file inside that root. Automatic
discovery rejects multiple root candidates or a root override file alongside a base.

Discovery emits versioned JSON with workloads from every profile, dependency edges,
and 1-based source locations. Environment rows distinguish literals, expressions,
and missing values, and record where inherited values came from. The inventory
includes values written in the Compose file, so review it before sharing. Discovery
leaves shell values unresolved and marks `env_file` declarations as unresolved
coverage. It opens neither those files nor dotenv files and starts no processes.

Git metadata comes from primary and standard linked-worktree layout files. Revisions
come from `HEAD`, loose refs, or packed refs. An unavailable revision is `null`.

Task 2 can consume `readInventory()` from [`src/inventory.js`](src/inventory.js).
Dependency edges are on each workload. Literal build paths are relative to the tree.
The compiler will need to cover every workload and environment row, resolve or
reject deferred inputs, and handle overlay declarations and graph validation.
