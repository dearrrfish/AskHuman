# AskHuman on Nix

AskHuman provides a Nix flake for running, installing, developing, and wrapping AskHuman via NixOS, nix-darwin, and Home Manager.

**Verified platforms:**

- Desktop (`askhuman`, `devShells.default`, `homeManagerModules.default`): `x86_64-linux`, `aarch64-darwin`
- Push relay (`askhuman-relay`, `nixosModules.askhuman-relay`): `x86_64-linux`, `aarch64-linux`, `aarch64-darwin`

## Quick Start

Run AskHuman setup (or pass `-- --help` for full CLI usage; bare `AskHuman` with no arguments prints usage and exits with code `1`):

```bash
nix run 'git+https://github.com/Naituw/AskHuman.git?lfs=1' -- setup
```

Install AskHuman into your user profile:

```bash
nix profile install 'git+https://github.com/Naituw/AskHuman.git?lfs=1'
```

Once installed, run `AskHuman setup` to connect your Agents or channels. Because `AskHuman setup` records the resolved store binary path in generated agent MCP configs and hooks, re-run `AskHuman setup` after Nix profile upgrades or garbage collection. On Linux, the package also installs the `askhuman.desktop` entry (`Exec=AskHuman --settings`) and hicolor icons under `$out/share/applications` and `$out/share/icons/hicolor`.

### Why `?lfs=1` and `inputs.self.lfs = true`

App icons under `src-tauri/icons/` are stored in Git LFS, and the Nix build (`packaging/nix/check-lfs.py`) checks that these files are materialized rather than unsmudged LFS pointers. GitHub's `github:` tarball fetcher downloads archive tarballs that do not support `?lfs=1` and omit LFS binary objects, so remote references must use the Git flake URL `git+https://github.com/Naituw/AskHuman.git?lfs=1`.

- **Nix 2.27+:** [`flake.nix`](../../flake.nix) declares `inputs.self.lfs = true;` so supported Nix versions fetch LFS objects automatically for Git sources.
- **Older Nix and local checkouts:** Pass `?lfs=1` on the Git or local flake reference (for example, `git+https://github.com/Naituw/AskHuman.git?lfs=1` remotely, or `nix build '.?lfs=1#askhuman'` from a local checkout).

## Overlay (`overlays.default`)

The flake exposes `overlays.default`, which adds `pkgs.askhuman` and `pkgs.askhuman-relay`.

Add AskHuman as a flake input and apply the overlay in your NixOS or nix-darwin configuration:

```nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    nix-darwin = {
      url = "github:nix-darwin/nix-darwin";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    askhuman = {
      url = "git+https://github.com/Naituw/AskHuman.git?lfs=1";
      # Optional: reuse your system nixpkgs (ensure it matches nixos-unstable packages
      # such as nodejs_24, pnpm_10, webkitgtk_4_1, and apple-sdk_26 on macOS).
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { nixpkgs, nix-darwin, askhuman, ... }: {
    # NixOS (x86_64-linux)
    nixosConfigurations.my-linux-host = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux";
      modules = [
        ({ pkgs, ... }: {
          nixpkgs.overlays = [ askhuman.overlays.default ];
          environment.systemPackages = [ pkgs.askhuman ];
        })
      ];
    };

    # nix-darwin (aarch64-darwin)
    darwinConfigurations.my-mac = nix-darwin.lib.darwinSystem {
      system = "aarch64-darwin";
      modules = [
        ({ pkgs, ... }: {
          nixpkgs.overlays = [ askhuman.overlays.default ];
          environment.systemPackages = [ pkgs.askhuman ];
        })
      ];
    };
  };
}
```

## Development Shell (`nix develop`)

Enter the development shell from a clone of the repository:

```bash
nix develop '.?lfs=1'
```

The shell inherits build inputs from `packaging/nix/package.nix` (`rustc`, `cargo`, `pnpm`, `nodejs_24`, `pkg-config`, `sqlite`, plus platform GUI/SDK dependencies such as WebKitGTK, GTK 3, and `libayatana-appindicator` on Linux or Swift and `apple-sdk_26` on macOS) and adds:

- `rust-analyzer`
- `clippy`
- `rustfmt`
- `cargo-audit`
- `git`

On Linux, the shell hook also populates `GSETTINGS_SCHEMAS_PATH`, `LD_LIBRARY_PATH`, `GIO_EXTRA_MODULES`, and `XDG_DATA_DIRS` so `cargo run --manifest-path src-tauri/Cargo.toml` and `pnpm install && pnpm tauri dev` work immediately inside `nix develop` (the Cargo workspace lives under `src-tauri/`, so pass `--manifest-path src-tauri/Cargo.toml` and install JS dependencies with `pnpm install` before `pnpm tauri dev`).

To format Nix files or run the flake verification suite locally:

```bash
nix fmt
nix flake check '.?lfs=1' --print-build-logs
```

## Home Manager (`homeManagerModules.default`)

The flake exports `homeManagerModules.default` (aliased to `homeManagerModules.askhuman`), which defines `programs.askhuman`.

### Example

```nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    askhuman.url = "git+https://github.com/Naituw/AskHuman.git?lfs=1";
  };

  outputs = { nixpkgs, home-manager, askhuman, ... }: {
    homeConfigurations.my-user = home-manager.lib.homeManagerConfiguration {
      pkgs = nixpkgs.legacyPackages.x86_64-linux; # or aarch64-darwin
      modules = [
        askhuman.homeManagerModules.default
        ({ config, ... }: {
          programs.askhuman = {
            enable = true;

            # Optional environment variables baked into the AskHuman wrapper.
            # Values enter /nix/store (world-readable), so do not place secrets here.
            extraEnv = {
              ASKHUMAN_ENV_SOURCE_NAME = "Workstation";
            };

            # Linux only: work around WebKitGTK DMABUF rendering issues on Wayland.
            # Ignored on macOS.
            waylandWorkaround = true;
          };

          # Reference `finalPackage` in custom agent wrappers or IDE MCP configs so
          # `extraEnv` and `waylandWorkaround` apply:
          # command = "${config.programs.askhuman.finalPackage}/bin/AskHuman";
          # args = [ "mcp" ];
        })
      ];
    };
  };
}
```

### Option Reference

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `programs.askhuman.enable` | `bool` | `false` | Enables AskHuman and adds `finalPackage` to `home.packages`. |
| `programs.askhuman.package` | `package` | `self.packages.${system}.askhuman` | Base AskHuman package to install (can be set to `pkgs.askhuman` if using the overlay). |
| `programs.askhuman.finalPackage` | `package` (read-only) | Derived from `package` | Effective package wrapped with `extraEnv` and `waylandWorkaround` when configured. Use `"${config.programs.askhuman.finalPackage}/bin/AskHuman"` in custom agent wrappers and IDE MCP configurations so every invocation shares the same wrapper environment. |
| `programs.askhuman.extraEnv` | `attrsOf str` | `{ }` | Environment variables injected into the AskHuman wrapper (for example, `ASKHUMAN_ENV_SOURCE_NAME`; see [Environment Variables](../../docs/wiki/environment-variables.en.md)). Values are written into the wrapper in `/nix/store`, so do not store secrets here. |
| `programs.askhuman.waylandWorkaround` | `bool` | `false` | Linux only: sets `WEBKIT_DISABLE_DMABUF_RENDERER=1` in the wrapper to mitigate WebKitGTK DMABUF rendering glitches on Wayland. Ignored on macOS. |

> **Note on wrapper propagation:** When you run `AskHuman setup` or enable AskHuman's own login item, AskHuman records the resolved binary path (`.AskHuman-wrapped` on Linux). Those direct invocations bypass the outer Home Manager wrapper, so reference `"${config.programs.askhuman.finalPackage}/bin/AskHuman"` explicitly in custom MCP/agent configs when you rely on `extraEnv` or `waylandWorkaround`.

## Push Relay Server (`askhuman-relay` & NixOS Module)

The flake packages the zero-dependency Node.js push relay (`relay/`) as `packages.<system>.askhuman-relay` on `x86_64-linux`, `aarch64-linux`, and `aarch64-darwin` (and exposes `pkgs.askhuman-relay` via `overlays.default`). Unlike the desktop package, `askhuman-relay` does not depend on Git LFS assets.

### Build or Run Directly

```bash
nix build '.#askhuman-relay'
HOST=127.0.0.1 PORT=9000 nix run 'git+https://github.com/Naituw/AskHuman.git#askhuman-relay'
```

`HOST` defaults to `0.0.0.0` (matching Tencent SCF's expectation) and `PORT` defaults to `9000`. Setting `PORT=0` binds to an ephemeral port and logs the resolved `host:port` to `stderr`.

### NixOS Module (`nixosModules.default`)

The flake exports `nixosModules.default` (aliased to `nixosModules.askhuman-relay`), which defines a hardened systemd service under `services.askhuman-relay`.

```nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    askhuman = {
      url = "git+https://github.com/Naituw/AskHuman.git";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { nixpkgs, askhuman, ... }: {
    nixosConfigurations.relay-host = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux"; # or aarch64-linux
      modules = [
        askhuman.nixosModules.askhuman-relay
        {
          services.askhuman-relay = {
            enable = true;
            listenAddress = "127.0.0.1";
            port = 9000;
            # 0 for a single reverse proxy (Nginx/Caddy) that appends the client IP
            # to X-Forwarded-For; 1 behind two proxies (e.g. CDN + reverse proxy).
            trustedProxyHops = 0;

            # Load secrets (RELAY_HANDLE_KEY, APNS_KEY_P8, FCM_PRIVATE_KEY) at runtime
            # via systemd EnvironmentFile (compatible with sops-nix / agenix).
            environmentFiles = [ "/run/secrets/askhuman-relay.env" ];

            # Non-secret configuration only; values here enter /nix/store.
            extraEnv = {
              APNS_TOPIC = "com.example.askhuman";
            };
          };
        }
      ];
    };
  };
}
```

> **Reverse proxy note:** `trustedProxyHops` defaults to `0` so a single Nginx/Caddy proxy that appends the client IP at the end of `X-Forwarded-For` works out of the box. Do not expose the relay over plain HTTP on the public internet; terminate TLS in your reverse proxy and keep `listenAddress = "127.0.0.1"` with `openFirewall = false`.

#### Option Reference

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `services.askhuman-relay.enable` | `bool` | `false` | Enables the hardened `askhuman-relay` systemd service. |
| `services.askhuman-relay.package` | `package` | `self.packages.${system}.askhuman-relay` | Relay package to run (`pkgs.askhuman-relay` if using the overlay). |
| `services.askhuman-relay.listenAddress` | `str` | `"127.0.0.1"` | IP address or hostname passed as `HOST`. |
| `services.askhuman-relay.port` | `port` | `9000` | TCP port passed as `PORT`. |
| `services.askhuman-relay.openFirewall` | `bool` | `false` | Adds `port` to `networking.firewall.allowedTCPPorts`. |
| `services.askhuman-relay.trustedProxyHops` | `int` (`0..8`) | `0` | Passed as `TRUSTED_PROXY_HOPS` (`0` = single reverse proxy, `1` = two proxies, `2` = Tencent SCF). |
| `services.askhuman-relay.environmentFiles` | `listOf path` | `[ ]` | Systemd `EnvironmentFile` paths containing runtime secrets (`RELAY_HANDLE_KEY`, `APNS_KEY_P8`, `FCM_PRIVATE_KEY`) and provider config. Never copied to `/nix/store`. |
| `services.askhuman-relay.extraEnv` | `attrsOf str` | `{ }` | Non-secret environment variables written to `/nix/store`. Do not store secrets here. `listenAddress`, `port`, and `trustedProxyHops` take precedence over `HOST`, `PORT`, and `TRUSTED_PROXY_HOPS`. |

## Self-Update Behavior on Nix

Because binaries inside `/nix/store` are read-only and immutable, AskHuman detects Nix-managed installations and reports updates in externally-managed mode (`UpdateApplyMode::ExternallyManaged`): version checks and release notes still work, while in-place self-updates and Windows manual-prepare actions are hidden/refused with Nix upgrade guidance.

To upgrade AskHuman:

- **Flake / Home Manager / NixOS / nix-darwin:** Run `nix flake update askhuman` and rebuild/switch your configuration.
- **Nix profile:** Run `nix profile upgrade askhuman` (or reinstall with `nix profile install 'git+https://github.com/Naituw/AskHuman.git?lfs=1'`).

## Maintainer Cheat Sheet

### Updating `pnpmDeps.hash` after `pnpm-lock.yaml` changes

`packaging/nix/package.nix` pins frontend dependencies with `pkgs.fetchPnpmDeps` (`fetcherVersion = 3`). Whenever `pnpm-lock.yaml` changes, update `pnpmDeps.hash`:

1. **From CI:** Inspect the failing `nix` workflow job logs for the fixed-output derivation hash mismatch error, copy the `got: sha256-...` value, and update `hash` inside `pnpmDeps` in [`packaging/nix/package.nix`](./package.nix).
2. **Locally:** Temporarily replace `hash = "sha256-...";` in [`packaging/nix/package.nix`](./package.nix) with `hash = lib.fakeHash;`, run:

   ```bash
   nix build '.?lfs=1#askhuman'
   ```

   Copy the printed `got: sha256-...` hash back into `pnpmDeps.hash`.

### Rust dependencies and versions

- **`src-tauri/Cargo.lock`:** No manual hash updates are needed. `packaging/nix/package.nix` uses `cargoLock.lockFile = sourcePath + "/src-tauri/Cargo.lock";`, so `rustPlatform.buildRustPackage` reads the lockfile directly.
- **App version:** No manual Nix edit is needed. `packaging/nix/package.nix` reads `version` directly from `package.json`.
- **Relay version and sources:** `packaging/nix/relay.nix` reads `version` from `relay/package.json` and filters inputs with `lib.fileset.toSource` to `relay/package.json`, `relay/src`, and `relay/test`. No hash update is required because `relay/` has zero external npm dependencies.
- **Adding build-time files:** `packaging/nix/package.nix` filters inputs with `lib.fileset.toSource`. If a build change imports new files outside the currently listed directories (for example, a new shared asset under `ios/`), add that path to `fileset` in [`packaging/nix/package.nix`](./package.nix) and verify with `nix flake check '.?lfs=1' --print-build-logs`.
