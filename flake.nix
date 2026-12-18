{
  description = "System configs, 'dotfiles', and... stuff";

  inputs = {
    nixpkgs = {
      #url = "github:nixos/nixpkgs/nixos-<ver>";
      url = "github:nixos/nixpkgs/nixos-unstable";
    };

    nixpkgs-unstable = {
      url = "github:nixos/nixpkgs/nixpkgs-unstable";
    };

    flake-utils = {
      url = "github:numtide/flake-utils";
    };

    home-manager = {
      #url = "github:nix-community/home-manager/release-<nixos-ver>";
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    neovim-flake = {
      #url = "git+ssh://git@github.com/pyqlsa/neovim-flake?ref=main";
      url = "github:pyqlsa/neovim-flake";
    };

    sops-nix = {
      url = "github:Mic92/sops-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    nixos-hardware = {
      url = "github:nixos/nixos-hardware/master";
    };

    comfyui-nix = {
      url = "github:pyqlsa/comfyui-nix/main";
    };

    llm-agents = {
      url = "github:numtide/llm-agents.nix";
      inputs.nixpkgs.follows = "nixpkgs-unstable";
    };

    # Converts bun.lock into Nix expressions (fetchurl fixed-output derivations
    # per registry package) and provides a build hook that materializes
    # node_modules offline from the store. Same input/branch as
    # numtide/llm-agents.nix: Mic92's fork is the only line that accepts the
    # lockfileVersion >= 2 that bun >= 1.3 writes (upstream master rejects
    # ours: "Unsupported lockfile version: '2'"). Switch to
    # github:nix-community/bun2nix once these PRs land upstream:
    bun2nix = {
      # https://github.com/nix-community/bun2nix/pull/106
      # https://github.com/nix-community/bun2nix/pull/110
      url = "github:Mic92/bun2nix/llm-agents";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    jail-nix = {
      url = "sourcehut:~alexdavid/jail.nix";
    };

    disko = {
      url = "github:nix-community/disko/latest";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    { self
    , nixpkgs
    , nixpkgs-unstable
    , flake-utils
    , home-manager
    , neovim-flake
    , sops-nix
    , nixos-hardware
    , comfyui-nix
    , llm-agents
    , bun2nix
    , jail-nix
    , disko
    , ...
    } @ inputs:
    let
      lib = import ./lib/stdlib-extended.nix { inherit inputs self; };
      overlays = [ self.overlays.default ];
      globalModules = [
        self.nixosModules.default
        sops-nix.nixosModules.sops
        comfyui-nix.nixosModules.default
        disko.nixosModules.disko
        home-manager.nixosModules.home-manager
        {
          home-manager.useGlobalPkgs = true;
          home-manager.useUserPackages = true;
          home-manager.users.pyqlsa.imports = [ self.nixosModules.pyq-home ];
        }
      ];
    in
    {
      lib = lib;
      nixosModules = rec {
        default = sys;
        sys = import ./modules;
        pyq-home = import ./hm-modules;
      };

      overlays = rec {
        default = packages;
        packages = lib.composeManyExtensions [
          #inputs.neovim-flake.overlays.default
          comfyui-nix.overlays.default
          llm-agents.overlays.shared-nixpkgs
          bun2nix.overlays.default
          (import ./pkgs { inherit lib; })
          (final: prev: {
            neovimPQ = inputs.neovim-flake.packages.${final.stdenv.hostPlatform.system}.default;
            llama-cpp = inputs.nixpkgs-unstable.legacyPackages.${final.stdenv.hostPlatform.system}.llama-cpp;
            llama-swap = inputs.nixpkgs-unstable.legacyPackages.${final.stdenv.hostPlatform.system}.llama-swap;
            #ffmpeg_6-full = inputs.nixpkgs-unstable.legacyPackages.${final.stdenv.hostPlatform.system}.ffmpeg_6-full;
          })
        ];
      };

      nixosConfigurations = import ./hosts {
        inherit self inputs overlays;
        modules = globalModules;
      };

      # just home manager
      #homeConfigurations = {
      #  pyqlsa = home-manager.lib.homeManagerConfiguration {
      #    inherit pkgs;
      #    modules = [ self.nixosModules.pyq-home ];
      #  };
      #};
    } // (flake-utils.lib.eachDefaultSystem (system:
    let
      pkgs = import nixpkgs {
        inherit system overlays;
        config = { allowUnfree = true; };
      };
    in
    {
      devShells = {
        # Toolchain for the bun workspace in pkgs/pi-config/packages: bun
        # (same 1.4.x line the jail runs) + the native bun2nix CLI (the
        # published WASM bun2nix rejects lockfileVersion 2). Used directly
        # and by scripts/gen-bun-nix.sh.
        js = pkgs.mkShell {
          packages = [ pkgs.bun pkgs.bun2nix ];
        };
        py = import ./shells/py.nix {
          inherit pkgs;
          python = pkgs.python-basic;
          name = "py";
        };
        py-full = import ./shells/py.nix {
          inherit pkgs;
          python = pkgs.python-full;
          name = "py-full";
        };
        krokiet = import ./shells/krokiet.nix {
          inherit pkgs;
        };
      };
    } // lib.optionalAttrs (lib.strings.hasSuffix "-linux" system) (
      let
        # bubblewrap-jailed pi, from ./pkgs/jailed.nix. jail-nix's default base
        # permissions require `bubblewrap` and `shadow`, both Linux-only in
        # nixpkgs, so these outputs exist only on linux systems.
        #
        # Note: the gate above is a plain string test on purpose; deriving it
        # from `self.overlays`/the pkgs import would recurse infinitely, since
        # eachDefaultSystem forces this attrset while the flake outputs are still
        # being constructed.
        jailedPi = pkgs.jailed.pi;
      in
      {
        packages = {
          "jailed-pi" = jailedPi;
        };
        checks = {
          # Builds the pi packages store copy and runs its checkPhase
          # (bun test over the workspace; fully offline).
          pi-web-tools = pkgs.jailed.piConfig."pi-packages";
        };
        apps = {
          "jailed-pi" = {
            type = "app";
            program = "${jailedPi}/bin/pi";
          };
        };
      }
    )));
}
