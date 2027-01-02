{
  lib,
  stdenvNoCC,
  nodejs-slim_24,
  makeWrapper,
  source ? ../..,
}:

let
  sourcePath =
    if builtins.isPath source then source else /. + builtins.unsafeDiscardStringContext source.outPath;

  relayPackageJson = builtins.fromJSON (builtins.readFile (sourcePath + "/relay/package.json"));
  inherit (relayPackageJson) version;

  relayRoot = sourcePath + "/relay";
  nodeBin = lib.getExe nodejs-slim_24;
in
stdenvNoCC.mkDerivation {
  pname = "askhuman-relay";
  inherit version;

  src = lib.fileset.toSource {
    root = relayRoot;
    fileset = lib.fileset.unions [
      (relayRoot + "/package.json")
      (relayRoot + "/src")
      (relayRoot + "/test")
    ];
  };

  dontBuild = true;

  nativeBuildInputs = [ makeWrapper ];

  doCheck = true;

  checkPhase = ''
    runHook preCheck
    ${nodeBin} --test test/*.test.js
    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/lib/askhuman-relay" "$out/bin"
    cp package.json "$out/lib/askhuman-relay/"
    cp -r src "$out/lib/askhuman-relay/src"
    makeWrapper "${nodeBin}" "$out/bin/askhuman-relay" \
      --add-flags "$out/lib/askhuman-relay/src/adapters/scf.js"
    runHook postInstall
  '';

  doInstallCheck = true;

  installCheckPhase = ''
    runHook preInstallCheck
    ${nodeBin} -e '
      const assert = require("node:assert/strict");
      const { spawn } = require("node:child_process");
      const { once } = require("node:events");
      const bin = process.argv[1];
      (async () => {
        const child = spawn(bin, [], {
          env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: "0" },
          stdio: ["ignore", "ignore", "pipe"],
        });
        try {
          const port = await new Promise((resolve, reject) => {
            let stderr = "";
            const timer = setTimeout(() => reject(new Error(`startup timeout: ''${stderr}`)), 5000);
            child.once("error", (err) => { clearTimeout(timer); reject(err); });
            child.once("exit", (code, signal) => {
              clearTimeout(timer);
              reject(new Error(`exited early (code=''${code}, signal=''${signal}): ''${stderr}`));
            });
            child.stderr.on("data", (chunk) => {
              stderr += chunk.toString("utf8");
              const m = stderr.match(/askhuman relay listening on 127\.0\.0\.1:(\d+)/);
              if (m) {
                clearTimeout(timer);
                child.removeAllListeners("error");
                child.removeAllListeners("exit");
                resolve(Number(m[1]));
              }
            });
          });
          const res = await fetch(`http://127.0.0.1:''${port}/v1/health`, {
            headers: { connection: "close" },
          });
          assert.equal(res.status, 200);
          assert.deepEqual(await res.json(), {
            ok: true,
            v: 1,
            apns: false,
            fcm: false,
            providers: [],
          });
          const exited = once(child, "exit");
          child.kill("SIGTERM");
          const [code, signal] = await exited;
          assert.equal(code, 0);
          assert.equal(signal, null);
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    ' "$out/bin/askhuman-relay"
    runHook postInstallCheck
  '';

  meta = {
    description = "Stateless APNs/FCM push relay server for AskHuman";
    homepage = "https://github.com/Naituw/AskHuman";
    license = lib.licenses.mit;
    mainProgram = "askhuman-relay";
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
      "aarch64-darwin"
      "x86_64-darwin"
    ];
  };
}
