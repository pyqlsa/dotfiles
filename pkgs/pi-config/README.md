# pi-config

Declarative configuration for the pi coding agent, built into the Nix store
and bind-mounted into the jail (see `../jailed.nix`):

- **`settings.json`** / **`models.json`** — written into the store as
  single files (`writeText`), bypassing home-manager's symlink chain.
- **`packages/`** — local pi packages, built as a bun workspace into one
  store derivation (`pi-agent-packages`).

## Packages

| Package | Purpose |
|---|---|
| [`pi-web-tools`](packages/pi-web-tools/) | `searxng_search` + `web_fetch` + `web_download` (in-process TS, parse5 extraction) |
| [`pi-config-utils`](packages/pi-config-utils/) | Dependency-free `packageSettings` reader shared by local packages |
| [`pi-statusline`](packages/pi-statusline/) | Custom two-line footer: model, effort, context, compaction, git branch, session stats, tokens/sec |

## Workspace / dependency workflow

`packages/` is a bun workspace (root `package.json`, one `bun.lock`, one
generated `bun.nix`). Upstream deps are never vendored: `bun.nix` is a
manifest of `fetchurl` fixed-output derivations (one per registry package,
hashes from `bun.lock`), and the Nix build materializes `node_modules`
offline via the [bun2nix] hook.

[bun2nix]: https://github.com/nix-community/bun2nix

### Adding a local package
Create `packages/<name>/package.json` (+ code/tests). The root workspace
globs `*`, so it is picked up automatically. Depend on other local packages
with `"<name>": "workspace:*"`.

### Adding an upstream dependency
```sh
nix develop .#js --command bun add <pkg> -w pi-web-tools  # or edit the member's package.json
./scripts/gen-bun-nix.sh                             # regenerate packages/bun.nix
```
Commit `bun.lock` and `bun.nix`. The published WASM bun2nix rejects
`lockfileVersion: 2` (what bun >= 1.3 writes), so `gen-bun-nix.sh` drives
the native CLI from the `js` devShell.

### Tests
`bun test` over the workspace (unit + socket-level integration +
factory-level, all offline). Run locally with
`nix develop .#js --command bun test`; the Nix build runs the same suite in
its check phase:

```sh
nix build .#checks.x86_64-linux.pi-packages
```

## Store layout
`pi-agent-packages` copies the workspace into the store, including the root
`node_modules` (which holds the `.bun` package store the member symlinks
point into), and strips `tests/`. The copy keeps its symlinks: member-level
entries are relative symlinks into `.bun`, and dereferencing them breaks
transitive resolution (e.g. `parse5` -> `entities`).
`pi-web-tools/node_modules/typebox` exists for test-time resolution; at runtime
pi maps the `typebox` import to its own copy.
