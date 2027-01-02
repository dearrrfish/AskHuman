{
  self,
  nixpkgs,
  pkgs,
  lib ? pkgs.lib,
}:

let
  nixosModule = import ./nixos-module.nix { inherit self; };

  evalNixos =
    system: extraModule:
    (nixpkgs.lib.nixosSystem {
      inherit system;
      modules = [
        { system.stateVersion = lib.trivial.release; }
        nixosModule
        extraModule
      ];
    }).config;

  disabled = evalNixos "x86_64-linux" {
    services.askhuman-relay.enable = false;
  };

  minimalX64 = evalNixos "x86_64-linux" {
    services.askhuman-relay.enable = true;
  };

  minimalAarch64 = evalNixos "aarch64-linux" {
    services.askhuman-relay.enable = true;
  };

  customPkg = {
    type = "derivation";
    name = "custom-askhuman-relay";
    outPath = "/nix/store/00000000000000000000000000000000-custom-askhuman-relay";
    meta.mainProgram = "askhuman-relay";
  };

  custom = evalNixos "x86_64-linux" {
    services.askhuman-relay = {
      enable = true;
      package = customPkg;
      listenAddress = "0.0.0.0";
      port = 9443;
      openFirewall = true;
      trustedProxyHops = 1;
      environmentFiles = [ "/run/secrets/askhuman-relay.env" ];
      extraEnv = {
        APNS_TOPIC = "com.example.askhuman";
        HOST = "198.51.100.1";
        PORT = "1234";
        TRUSTED_PROXY_HOPS = "5";
      };
    };
  };

  checkDefaults =
    label: system: cfg:
    let
      unit = cfg.systemd.services.askhuman-relay;
      sc = unit.serviceConfig;
    in
    [
      {
        assertion = cfg.services.askhuman-relay.package == self.packages.${system}.askhuman-relay;
        message = "${label}: default package should resolve from self.packages.${system}.askhuman-relay";
      }
      {
        assertion = unit.wantedBy == [ "multi-user.target" ];
        message = "${label}: unit should be wanted by multi-user.target";
      }
      {
        assertion = unit.environment.HOST == "127.0.0.1";
        message = "${label}: default HOST should be 127.0.0.1";
      }
      {
        assertion = unit.environment.PORT == "9000";
        message = "${label}: default PORT should be 9000";
      }
      {
        assertion = unit.environment.TRUSTED_PROXY_HOPS == "0";
        message = "${label}: default TRUSTED_PROXY_HOPS should be 0";
      }
      {
        assertion = !(sc ? EnvironmentFile);
        message = "${label}: EnvironmentFile should be omitted when environmentFiles is empty";
      }
      {
        assertion = sc.DynamicUser == true;
        message = "${label}: DynamicUser should be enabled";
      }
      {
        assertion = sc.ProtectSystem == "strict";
        message = "${label}: ProtectSystem should be strict";
      }
      {
        assertion = sc.NoNewPrivileges == true;
        message = "${label}: NoNewPrivileges should be enabled";
      }
      {
        assertion = sc.PrivateTmp == true;
        message = "${label}: PrivateTmp should be enabled";
      }
      {
        assertion = sc.ProtectHome == true;
        message = "${label}: ProtectHome should be enabled";
      }
      {
        assertion = sc.MemoryDenyWriteExecute == false;
        message = "${label}: MemoryDenyWriteExecute must be false for V8 JIT";
      }
      {
        assertion =
          builtins.elem "AF_INET" sc.RestrictAddressFamilies
          && builtins.elem "AF_INET6" sc.RestrictAddressFamilies
          && builtins.elem "AF_UNIX" sc.RestrictAddressFamilies;
        message = "${label}: RestrictAddressFamilies must allow AF_INET, AF_INET6, and AF_UNIX";
      }
      {
        assertion = cfg.networking.firewall.allowedTCPPorts == [ ];
        message = "${label}: firewall port must remain closed by default";
      }
    ];

  customUnit = custom.systemd.services.askhuman-relay;

  evalAssertions = [
    {
      assertion = !(disabled.systemd.services ? askhuman-relay);
      message = "disabled config must not define systemd.services.askhuman-relay";
    }
    {
      assertion = disabled.networking.firewall.allowedTCPPorts == [ ];
      message = "disabled config must not open firewall ports";
    }
  ]
  ++ checkDefaults "minimal-x86_64-linux" "x86_64-linux" minimalX64
  ++ checkDefaults "minimal-aarch64-linux" "aarch64-linux" minimalAarch64
  ++ [
    {
      assertion = customUnit.environment.HOST == "0.0.0.0";
      message = "custom listenAddress should override extraEnv.HOST";
    }
    {
      assertion = customUnit.environment.PORT == "9443";
      message = "custom port should override extraEnv.PORT";
    }
    {
      assertion = customUnit.environment.TRUSTED_PROXY_HOPS == "1";
      message = "custom trustedProxyHops should override extraEnv.TRUSTED_PROXY_HOPS";
    }
    {
      assertion = customUnit.environment.APNS_TOPIC == "com.example.askhuman";
      message = "custom extraEnv keys should be preserved";
    }
    {
      assertion = customUnit.serviceConfig.EnvironmentFile == [ "/run/secrets/askhuman-relay.env" ];
      message = "custom environmentFiles should populate EnvironmentFile";
    }
    {
      assertion = builtins.elem 9443 custom.networking.firewall.allowedTCPPorts;
      message = "openFirewall = true should open the configured port";
    }
    {
      assertion = customUnit.serviceConfig.ExecStart == lib.getExe customPkg;
      message = "ExecStart should reference lib.getExe of the configured package";
    }
  ];

  failedAssertions = builtins.filter (a: !a.assertion) evalAssertions;
  failureMessages = lib.concatMapStringsSep "\n" (a: "- ${a.message}") failedAssertions;
in
assert lib.assertMsg (
  failedAssertions == [ ]
) "NixOS relay module eval tests failed:\n${failureMessages}";
# Keep this derivation free of Linux package references so it builds cleanly on aarch64-darwin.
pkgs.runCommand "askhuman-nixos-module-eval" { } ''
  touch "$out"
''
