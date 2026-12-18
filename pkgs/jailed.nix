# adapted from: https://github.com/andersonjoseph/jailed-agents
{ lib
, final
, prev
, ...
}:
let
  #jail = lib.jail.init final;
  jail = lib.jail.extend {
    pkgs = final;
    additionalCombinators = combinators: {
      banner =
        (import ./combinators/banner.nix {
          inherit combinators lib;
          pkgs = final;
        }).impl;
    };
  };

  # Config files copied directly into the store for bind-mounting into the jail.
  piConfig = import ./pi-config { inherit lib; pkgs = final; };

  commonPkgs = with final; [
    bashInteractive
    coreutils
    curl
    wget
    jq
    git
    which
    ripgrep
    gnugrep
    gawkInteractive
    ps
    findutils
    gzip
    unzip
    gnutar
    diffutils
    gnused
  ];

  commonJailOptions = with jail.combinators;  [
    network
    time-zone
    no-new-session
  ];

  makeJailedAgent =
    { name
    , pkg
    , bannerMsg ? ""
    , extraPkgs ? [ ]
    , extraTmpfs ? [ ]
    , extraReadwriteDirs ? [ ]
    , extraReadonlyDirs ? [ ]
    , baseJailOptions ? commonJailOptions
    , basePackages ? commonPkgs
    , wrapperCommands ? ""
    , env ? { }
      # Opt-in access to the host Nix daemon: the agent can then build and run
      # arbitrary nixpkgs packages. Grants no root, config writes, or system
      # rebuild. When true:
      #   - ro-bind /nix, deferred so it lands after (and shadows) jail.nix's
      #     per-path runtime-closure binds (upstream commit 034b0a9)
      #   - rw-bind /nix/var/nix/daemon-socket (Nix >= 2.8's "auto" store URI
      #     resolves there; no env vars needed)
      #   - ro-bind /etc/nix/nix.conf
      #   - adds nix to PATH
    , enableNix ? false
      # Read-only mount of the active NixOS/system config dir; read-only by
      # design, null disables, only used when enableNix.
    , nixConfigDir ? "/etc/nixos"
    ,
    }:
    jail name pkg (
      with jail.combinators;
      (
        baseJailOptions
        ++ [ (banner "${bannerMsg}") ]
        ++ [ mount-cwd ]
        # Extra tmpfs to guard specific subdirectories of cwd from r/w (e.g.
        # when the jail is launched from $HOME).
        ++ (map (p: tmpfs (noescape p)) (extraTmpfs))
        # Commands that run inside the jail, in the wrapper script, before the
        # binary is exec'd.
        ++ [
          (wrap-entry (entry: ''
            ${wrapperCommands}
            exec ${entry}
          ''))
        ]
        # r/w dirs (created if missing).
        ++ (map
          (p: add-runtime ''
            if [ ! -d ${p} ]; then
              mkdir -p ${p}
            fi
          '')
          (extraReadwriteDirs))
        ++ (map (p: readwrite (noescape p)) (extraReadwriteDirs))
        ++ (map (p: readonly (noescape p)) extraReadonlyDirs)
        ++ [ (add-pkg-deps basePackages) ]
        # nix CLI joins the extra packages only when daemon access is opted in.
        ++ [ (add-pkg-deps (extraPkgs ++ lib.optionals enableNix [ final.nix ])) ]
        ++ (prev.lib.mapAttrsToList set-env env)
        # --- opt-in Nix daemon access; see the param docs above ---
        ++ (lib.optionals enableNix [
          (defer (ro-bind "/nix" "/nix"))
          (readwrite "/nix/var/nix/daemon-socket")
          (readonly "/etc/nix/nix.conf")
        ])
        # --- read-only system config dir, only if enableNix ---
        ++ (lib.optional (enableNix && (nixConfigDir != null)) (readonly (noescape nixConfigDir)))
      )
    );
in
rec
{
  inherit piConfig;

  makeJailedPi =
    { name ? "jailed-pi"
    , pkg ? final.llm-agents.pi
    , bannerMsg ? ""
    , extraPkgs ? [ ]
    , extraReadwriteDirs ? [ ]
    , extraReadonlyDirs ? [ ]
    , sessionDir ? "~/.pi/agent/sessions"
    , baseJailOptions ? commonJailOptions
    , basePackages ? commonPkgs
    , enableNix ? false
    , nixConfigDir ? "/etc/nixos"
    , env ? { }
    ,
    }: makeJailedAgent {
      inherit name pkg bannerMsg extraPkgs extraReadonlyDirs baseJailOptions basePackages;
      inherit enableNix nixConfigDir;
      # rw session store so pi can resume sessions (home is a tmpfs).
      extraReadwriteDirs = extraReadwriteDirs ++ [ sessionDir ];
      # tmpfs over pi's config dir: no write leakage to the host (the jail
      # may be launched from $HOME).
      extraTmpfs = [ "~/.pi/agent" ];
      # Link config and packages into the jail.
      wrapperCommands = ''
        ln -s ${piConfig.settings-json} "$HOME/.pi/agent/settings.json"
        ln -s ${piConfig.models-json} "$HOME/.pi/agent/models.json"
        ln -s ${piConfig.pi-packages} "$HOME/.pi/agent/packages"
      '';
      env = env // {
        PI_CODING_AGENT_DIR = (jail.combinators.noescape "~/.pi/agent");
        PI_CODING_AGENT_SESSION_DIR = (jail.combinators.noescape sessionDir);
      };
    };
  pi = (makeJailedPi {
    name = "pi";
    enableNix = true;
    nixConfigDir = null; # we run from a git-controlled flake, not `configuration.nix`
    extraPkgs = with final;[
      python-basic
      bun
    ];
  });
}
