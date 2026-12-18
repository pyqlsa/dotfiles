#!/bin/sh
#
# Regenerate pkgs/pi-config/packages/bun.nix from bun.lock. bun.nix is the
# Nix-side mirror of bun.lock (one fetchurl FOD per registry package, hashes
# from the lockfile) and is committed so builds never hit the npm registry.
# Run after `bun add` / `bun update` in the workspace.
#
# Uses the native (Rust) bun2nix CLI from the `js` devShell; the published
# WASM bun2nix rejects lockfileVersion 2 (bun >= 1.3).
#
# POSIX sh: /bin/sh exists in the jail (bwrap binds a store bash) but there
# is no /usr there, so an env shebang cannot run.
set -eu

cd "$(dirname "$0")/.."

WS=pkgs/pi-config/packages

exec nix develop .#js --command bun2nix -l "$WS/bun.lock" -o "$WS/bun.nix"
