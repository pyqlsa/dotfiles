{ lib, pkgs }:

let
  # Copy config files directly into the store so we can bind them into the jail.
  # This bypasses home-manager's symlink chain while keeping everything declarative.
  settings-json = pkgs.writeText "pi-settings.json" (builtins.readFile ./settings.json);
  models-json = pkgs.writeText "pi-models.json" (builtins.readFile ./models.json);

  # packages/ is a bun workspace (packages/package.json). Upstream deps are
  # declared in each member's package.json, locked in bun.lock, and mirrored
  # in bun.nix (one fetchurl FOD per registry package, hashes from the
  # lockfile). bun.nix is committed; regenerate it with
  # scripts/gen-bun-nix.sh after `bun add`. The bun2nix hook runs an offline
  # `bun install` from bunDeps, so the build needs no registry access.
  # doCheck runs the hook's `bun test` over the workspace (offline).
  pi-packages = pkgs.stdenvNoCC.mkDerivation (finalAttrs: {
    pname = "pi-agent-packages";
    version = "1.2.0";
    src = ./packages;

    nativeBuildInputs = [ pkgs.bun2nix.hook ];
    bunDeps = pkgs.bun2nix.fetchBunDeps { bunNix = ./packages/bun.nix; };
    # The workspace root is the build dir, so bunRoot needs no override.

    # No workspace dep has lifecycle scripts; set to false if one does.
    dontRunLifecycleScripts = true;

    # No compile step: pi loads the TS sources via jiti.
    dontUseBunBuild = true;

    doCheck = true;

    installPhase = ''
      runHook preInstall
      mkdir -p $out
      # Copy the workspace into the store, including the root node_modules
      # (the .bun package store). Keep symlinks: member-level entries are
      # relative symlinks into .bun, and dereferencing them breaks
      # transitive resolution (parse5 -> entities).
      cp -r --no-preserve=mode,ownership ./. $out/
      # Strip tests: the store copy is what pi loads.
      find $out -type d -name tests -prune -exec rm -rf {} +
      runHook postInstall
    '';
  });

in
{
  inherit settings-json models-json pi-packages;
}
# build cache buster
