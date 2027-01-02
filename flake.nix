{
  description = "AskHuman - Human-in-the-loop interaction tool for AI agents";

  inputs = {
    self.lfs = true;
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;
      desktopSystems = [
        "x86_64-linux"
        "aarch64-darwin"
      ];
      relaySystems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forDesktopSystems =
        f: lib.genAttrs desktopSystems (system: f system nixpkgs.legacyPackages.${system});
      forRelaySystems = f: lib.genAttrs relaySystems (system: f system nixpkgs.legacyPackages.${system});
    in
    {
      packages = forRelaySystems (
        system: pkgs:
        let
          askhuman-relay = pkgs.callPackage ./packaging/nix/relay.nix { source = self; };
        in
        {
          inherit askhuman-relay;
        }
        // lib.optionalAttrs (builtins.elem system desktopSystems) (
          let
            askhuman = pkgs.callPackage ./packaging/nix/package.nix { source = self; };
          in
          {
            inherit askhuman;
            default = askhuman;
          }
        )
      );

      overlays.default = import ./packaging/nix/overlay.nix;

      nixosModules = {
        askhuman-relay = import ./packaging/nix/nixos-module.nix { inherit self; };
        default = self.nixosModules.askhuman-relay;
      };

      homeManagerModules = {
        askhuman = import ./packaging/nix/hm-module.nix { inherit self; };
        default = self.homeManagerModules.askhuman;
      };

      devShells = forDesktopSystems (
        system: pkgs: {
          default = pkgs.callPackage ./packaging/nix/devshell.nix {
            askhuman = self.packages.${system}.askhuman;
          };
        }
      );

      formatter = forRelaySystems (_system: pkgs: pkgs.nixfmt);

      checks = forRelaySystems (
        system: pkgs:
        {
          relay-build = self.packages.${system}.askhuman-relay;
          nixos-module-eval = import ./packaging/nix/nixos-eval-tests.nix {
            inherit self nixpkgs pkgs;
          };
        }
        // lib.optionalAttrs (builtins.elem system desktopSystems) (
          let
            askhuman = self.packages.${system}.askhuman;
          in
          {
            build = askhuman;
            smoke-test = pkgs.runCommand "askhuman-smoke-test" { } ''
              HOME=$(mktemp -d)
              export HOME
              bin="${askhuman}/bin/AskHuman"
              "$bin" --help >/dev/null
              "$bin" --agent-help >/dev/null
              "$bin" --scripting-help >/dev/null
              "$bin" --version >/dev/null
              touch "$out"
            '';
            hm-module-eval = import ./packaging/nix/hm-eval-tests.nix {
              inherit self nixpkgs pkgs;
            };
          }
        )
      );
    };
}
