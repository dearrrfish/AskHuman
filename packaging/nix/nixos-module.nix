{ self }:
{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.askhuman-relay;
in
{
  options.services.askhuman-relay = {
    enable = lib.mkEnableOption "AskHuman push notification relay server";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.askhuman-relay;
      defaultText = lib.literalExpression "self.packages.\${pkgs.stdenv.hostPlatform.system}.askhuman-relay";
      description = "AskHuman relay package to run.";
    };

    listenAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = "IP address or hostname for the relay HTTP server to bind to.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 9000;
      description = "TCP port for the relay HTTP server to listen on.";
    };

    openFirewall = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Whether to open the configured TCP port in the firewall.";
    };

    trustedProxyHops = lib.mkOption {
      type = lib.types.ints.between 0 8;
      default = 0;
      description = ''
        Number of trusted proxy hops appended after the client IP in X-Forwarded-For.
        Use 0 behind a single reverse proxy (Nginx/Caddy) that appends the client IP,
        1 behind two proxies (for example CDN + reverse proxy), or 2 for Tencent SCF.
      '';
    };

    environmentFiles = lib.mkOption {
      type = lib.types.listOf lib.types.path;
      default = [ ];
      example = [ "/run/secrets/askhuman-relay.env" ];
      description = ''
        Systemd EnvironmentFile paths supplying runtime secrets (such as
        RELAY_HANDLE_KEY, APNS_KEY_P8, and FCM_PRIVATE_KEY) and provider configuration.
        Read by systemd before dropping privileges and never copied to /nix/store.
      '';
    };

    extraEnv = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      example = {
        APNS_TOPIC = "com.example.askhuman";
      };
      description = ''
        Additional non-secret environment variables for the relay service.
        Values are written into /nix/store, so do not put secrets here.
        listenAddress, port, and trustedProxyHops take precedence over
        HOST, PORT, and TRUSTED_PROXY_HOPS.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    networking.firewall.allowedTCPPorts = lib.mkIf cfg.openFirewall [ cfg.port ];

    systemd.services.askhuman-relay = {
      description = "AskHuman push notification relay server";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];

      environment = cfg.extraEnv // {
        HOST = cfg.listenAddress;
        PORT = toString cfg.port;
        TRUSTED_PROXY_HOPS = toString cfg.trustedProxyHops;
      };

      serviceConfig = {
        ExecStart = lib.getExe cfg.package;
        EnvironmentFile = lib.mkIf (cfg.environmentFiles != [ ]) cfg.environmentFiles;
        Restart = "on-failure";
        RestartSec = "5s";
        DynamicUser = true;
        CapabilityBoundingSet = "";
        AmbientCapabilities = "";
        NoNewPrivileges = true;
        PrivateTmp = true;
        PrivateDevices = true;
        PrivateUsers = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectKernelLogs = true;
        ProtectControlGroups = true;
        ProtectClock = true;
        ProtectHostname = true;
        ProtectProc = "invisible";
        ProcSubset = "pid";
        LockPersonality = true;
        # Node.js V8 JIT requires writable+executable memory pages.
        MemoryDenyWriteExecute = false;
        # AF_UNIX is required for local DNS/nscd resolution on NixOS.
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
        ];
        RestrictNamespaces = true;
        RestrictRealtime = true;
        RestrictSUIDSGID = true;
        SystemCallArchitectures = "native";
        SystemCallFilter = [
          "@system-service"
          "~@privileged"
          "~@resources"
        ];
        UMask = "0077";
      };
    };
  };
}
