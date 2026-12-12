"""Private runtime boundaries, recovery, ownership and normalization vectors."""

import copy
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HELPERS = Path(__file__).resolve().parents[1] / "home-manager"
sys.path.insert(0, str(HELPERS))
spec = importlib.util.spec_from_file_location(
    "askhuman_runtime", HELPERS / "runtime.py"
)
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.home = Path(self.directory.name) / "home"
        self.home.mkdir()
        account = patch.object(
            runtime.pwd, "getpwuid", return_value=SimpleNamespace(pw_dir=str(self.home))
        )
        self.account = account.start()
        self.addCleanup(account.stop)
        self.state = self.home / "state"
        self.manifest = {
            "enabled": True,
            "settings": {},
            "secretFiles": {},
            "integrations": {},
            "executable": "/package/bin/AskHuman",
        }

    def config(self, value):
        path = self.home / ".askhuman/config.json"
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps(value))
        return path

    def test_macos_cursor_desktop_cannot_implicitly_start_daemon(self):
        manifest = self.manifest | {"integrations": {"cursor": {"mode": "mcp"}}}
        path = ("cursorDesktop", "suppressBackgroundCompletionFollowUp")
        with patch.object(runtime.sys, "platform", "darwin"):
            runtime.preflight_cursor_desktop(
                manifest, self.home, manifest["integrations"]
            )
            declared = manifest | {"settings": {path[0]: {path[1]: True}}}
            with self.assertRaisesRegex(runtime.Error, "start the daemon"):
                runtime.preflight_cursor_desktop(
                    declared, self.home, manifest["integrations"]
                )
            config = self.config({path[0]: {path[1]: True}})
            with self.assertRaises(runtime.Error):
                runtime.preflight_cursor_desktop(
                    manifest, self.home, manifest["integrations"]
                )
            config.write_text("{}")
            bridge = self.home / ".askhuman/state/cursor-desktop/123.json"
            bridge.parent.mkdir(parents=True)
            bridge.write_text("{}")
            with self.assertRaises(runtime.Error):
                runtime.preflight_cursor_desktop(
                    manifest, self.home, manifest["integrations"]
                )
        self.assertFalse(self.state.exists())

    def test_cursor_guard_checks_flag_restored_by_ordinary_ownership(self):
        path = ("cursorDesktop", "suppressBackgroundCompletionFollowUp")
        config = self.config({path[0]: {path[1]: True}})
        declared = self.manifest | {"settings": {path[0]: {path[1]: False}}}
        with patch.object(runtime.sys, "platform", "darwin"):
            runtime.run(declared, self.home, self.state)
            self.assertFalse(json.loads(config.read_text())[path[0]][path[1]])
            removed = self.manifest | {"integrations": {"cursor": {"mode": "mcp"}}}
            with patch.object(runtime, "run_cli") as cli:
                with self.assertRaisesRegex(runtime.Error, "start the daemon"):
                    runtime.run(removed, self.home, self.state)
                cli.assert_not_called()
            self.assertTrue(json.loads(config.read_text())[path[0]][path[1]])

    def test_empty_and_dry_run_zero_writes_before_secret_open(self):
        runtime.run(self.manifest, self.home, self.state)
        self.assertEqual(list(self.home.iterdir()), [])
        self.manifest["secretFiles"] = {"channels.slack.botToken": "/missing/source"}
        with patch.object(runtime, "source_path", side_effect=AssertionError("opened")):
            runtime.run(self.manifest, self.home, self.state, dry_run=True)
        self.assertEqual(list(self.home.iterdir()), [])

    def test_autostart_desktop_cleanup_respects_dry_run_and_enabled(self):
        autostart = self.home / ".config/autostart"
        autostart.mkdir(parents=True)
        gui_desktop = autostart / "askhuman-guihost.desktop"
        daemon_desktop = autostart / "askhuman-daemon.desktop"
        other_desktop = autostart / "other.desktop"
        for desktop in (gui_desktop, daemon_desktop, other_desktop):
            desktop.write_text("[Desktop Entry]\n")

        runtime.run(self.manifest, self.home, self.state, dry_run=True)
        self.assertTrue(gui_desktop.exists())
        self.assertTrue(daemon_desktop.exists())
        self.assertTrue(other_desktop.exists())

        disabled = dict(self.manifest, enabled=False, executable=None)
        runtime.run(disabled, self.home, self.state)
        self.assertTrue(gui_desktop.exists())
        self.assertTrue(daemon_desktop.exists())
        self.assertTrue(other_desktop.exists())

        runtime.run(self.manifest, self.home, self.state)
        self.assertFalse(gui_desktop.exists())
        self.assertFalse(daemon_desktop.exists())
        self.assertTrue(other_desktop.exists())
        self.assertFalse(self.state.exists())

    def test_main_entrypoint_invokes_activate(self):
        manifest_path = Path(self.directory.name) / "manifest.json"
        manifest_path.write_text(json.dumps(self.manifest | {"settings": {"general": {"theme": "dark"}}}))
        with patch.object(
            sys,
            "argv",
            [
                "runtime.py",
                "--manifest",
                str(manifest_path),
                "--home",
                str(self.home),
                "--state-dir",
                str(self.state),
            ],
        ):
            runtime.main()
        self.assertEqual(
            json.loads((self.home / ".askhuman/config.json").read_text())["general"]["theme"],
            "dark",
        )

    def test_missing_secret_preserves_config_and_no_lock(self):
        path = self.config({"unknown": True})
        old = path.read_bytes()
        self.manifest["secretFiles"] = {
            "channels.slack.botToken": str(self.home / "missing")
        }
        with self.assertRaises(OSError):
            runtime.run(self.manifest, self.home, self.state)
        self.assertEqual(path.read_bytes(), old)
        self.assertFalse(self.state.exists())

    def test_store_symlink_source_rejected(self):
        source = self.home / "source"
        source.symlink_to("/nix/store")
        with self.assertRaises(runtime.Error):
            runtime.source_path(str(source))

    def test_cli_selects_system_with_explicit_home_and_sanitized_stderr(self):
        with (
            patch.dict(os.environ, {"HOME": "/wrong", "CODEX_HOME": "/wrong"}, clear=True),
            patch.object(runtime.subprocess, "run") as cli,
        ):
            runtime.run_cli("/bin/AskHuman", ["config", "--help"], self.home)
        self.assertEqual(
            cli.call_args.args[0],
            ["/bin/AskHuman", "--instance", "system", "config", "--help"],
        )
        kwargs = cli.call_args.kwargs
        self.assertEqual(kwargs["cwd"], "/")
        self.assertEqual(
            kwargs["env"],
            {
                "HOME": str(self.home),
                "CODEX_HOME": str(self.home / ".codex"),
                "XDG_CONFIG_HOME": str(self.home / ".config"),
                "ASKHUMAN_PUBLIC_EXECUTABLE": "/bin/AskHuman",
            },
        )
        self.assertEqual(kwargs["stderr"], runtime.subprocess.DEVNULL)

    def test_native_activation_with_another_account_home_refuses_before_writes(self):
        self.account.return_value.pw_dir = str(self.home.parent / "other-account")
        self.manifest["settings"] = {"general": {"theme": "dark"}}
        self.manifest["integrations"] = {"codex": {"mode": "mcp"}}
        with patch.object(runtime, "run_cli") as cli:
            with self.assertRaisesRegex(runtime.Error, "must match"):
                runtime.run(self.manifest, self.home, self.state)
            cli.assert_not_called()
        self.assertEqual(list(self.home.iterdir()), [])

    def test_secret_recovery_with_another_account_home_retains_pending_evidence(self):
        self.account.return_value.pw_dir = str(self.home.parent / "other-account")
        self.state.mkdir()
        pending = self.state / "secret-pending.json"
        pending.write_text("{}")
        with patch.object(runtime, "run_cli") as cli:
            with self.assertRaisesRegex(runtime.Error, "must match"):
                runtime.run({"enabled": False}, self.home, self.state)
            cli.assert_not_called()
        self.assertEqual(list(self.state.iterdir()), [pending])

    def test_secret_cli_rewrite_and_crash_recovers_original_structure(self):
        original = {
            "unknown": {"keep": 1},
            "general": {"theme": "light"},
            "channels": {"slack": {"appToken": "old-canary"}},
        }
        config = self.config(original)
        token = self.home / "token"
        token.write_text("new-canary")
        self.manifest["settings"] = {"general": {"theme": "dark"}}
        self.manifest["secretFiles"] = {"channels.telegram.botToken": str(token)}
        calls = []

        def cli(executable, args, home):
            calls.append(args)
            # Model upstream full-schema save plus migration of another credential.
            config.write_text(
                json.dumps(
                    {
                        "general": {"theme": "dark", "menuBarIcon": "on"},
                        "cursorDesktop": {
                            "suppressBackgroundCompletionFollowUp": False
                        },
                        "channels": {
                            "telegram": {"botToken": "new-canary"},
                            "slack": {"appToken": "keychain:slack"},
                        },
                    }
                )
            )

        def crash(name):
            if name == "secret-cli-complete":
                raise RuntimeError("simulated crash")

        with (
            patch.object(runtime, "run_cli", side_effect=cli),
            patch.object(runtime, "_checkpoint", side_effect=crash),
        ):
            with self.assertRaises(RuntimeError):
                runtime.run(self.manifest, self.home, self.state)
        pending = self.state / "secret-pending.json"
        self.assertTrue(pending.exists())
        self.assertEqual(pending.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.state.stat().st_mode & 0o777, 0o700)
        disabled = dict(
            self.manifest, enabled=False, settings={}, secretFiles={}, executable=None
        )
        with patch.object(runtime, "run_cli", side_effect=cli):
            runtime.run(disabled, self.home, self.state)
        result = json.loads(config.read_text())
        self.assertEqual(result["general"], {"theme": "light"})
        self.assertNotIn("cursorDesktop", result)
        self.assertEqual(result["unknown"], original["unknown"])
        self.assertEqual(result["channels"]["slack"]["appToken"], "keychain:slack")
        self.assertEqual(result["channels"]["telegram"]["botToken"], "new-canary")
        self.assertFalse(pending.exists())
        self.assertNotIn("canary", (self.state / "ledger.json").read_text())
        self.assertGreaterEqual(len(calls), 2)

    def test_secret_pending_conflict_fails_before_cli_or_ordinary_cleanup(self):
        config = self.config({"general": {"theme": "user-edit"}, "unknown": 1})
        runtime.ordinary._private_dir(self.state)
        token = self.home / "token"
        token.write_text("secret")
        runtime.ordinary.atomic_json(
            self.state / "secret-pending.json",
            {
                "version": 1,
                "home": str(self.home),
                "executable": "/bin/AskHuman",
                "original": {"general": {"theme": "dark"}, "unknown": 1},
                "requests": {"channels.slack.botToken": str(token)},
            },
        )
        before = config.read_bytes()
        with patch.object(
            runtime, "run_cli", side_effect=AssertionError("must not run")
        ):
            with self.assertRaisesRegex(runtime.Error, "changed"):
                runtime.run(self.manifest, self.home, self.state)
        self.assertEqual(config.read_bytes(), before)
        self.assertTrue((self.state / "secret-pending.json").exists())

    def test_pending_ordinary_missing_config_preserves_evidence_before_secrets(self):
        runtime.ordinary._private_dir(self.state)
        runtime.ordinary.atomic_json(
            self.state / "pending.json",
            {
                "version": 1,
                "ledger": {"version": 1, "leaves": [], "containers": []},
                "transitions": [],
                "containers": [],
            },
        )
        with patch.object(
            runtime, "run_cli", side_effect=AssertionError("must not run")
        ):
            with self.assertRaisesRegex(runtime.Error, "missing"):
                runtime.run(self.manifest, self.home, self.state)
        self.assertTrue((self.state / "pending.json").exists())

    def test_upstream_permission_hash_reference_vector(self):
        # Exact upstream agent_permission.rs trusted_hash_includes_status_message_like_codex.
        handler = {
            "command": '"/Users/wutian/.local/bin/AskHuman" __permission-hook codex',
            "timeout": 25 * 60 * 60,
            "statusMessage": "Waiting for AskHuman permission approval",
        }
        self.assertEqual(
            runtime.trusted_hash("PermissionRequest", {}, handler),
            "sha256:7ef2b2088c8e2c086cd1fb9ab238dfdc4f502d5da25e3b54dbab63ab74299d50",
        )

    def test_failed_secret_keeps_snapshot_without_replaying_cli_error(self):
        self.config({"unknown": 2})
        token = self.home / "token"
        token.write_text("canary")
        self.manifest["secretFiles"] = {"channels.slack.botToken": str(token)}
        with patch.object(
            runtime.subprocess,
            "run",
            side_effect=runtime.subprocess.CalledProcessError(
                1, "cli", stderr=b"canary"
            ),
        ):
            with self.assertRaisesRegex(runtime.Error, "partial") as error:
                runtime.run(self.manifest, self.home, self.state)
        self.assertNotIn("canary", str(error.exception))
        self.assertTrue((self.state / "secret-pending.json").exists())

    def test_native_backup_expansion_and_unknown_data(self):
        runtime.ordinary._private_dir(self.state)
        a = self.home / "a.json"
        a.write_bytes(b"private-original")
        runtime.backup_native([a], self.state)
        a.write_bytes(b"user-later")
        absent = self.home / "absent"
        runtime.backup_native([a, absent], self.state)
        saved = json.loads((self.state / "native-backups.json").read_text())["paths"]
        self.assertEqual(
            runtime.base64.b64decode(saved[str(a)]["content"]), b"private-original"
        )
        self.assertFalse(saved[str(absent)]["exists"])

    def test_matrix_rejects_unsupported_modes_and_capabilities(self):
        for agent, policy in (
            ("grok", {"mode": "cli"}),
            ("pi", {"mode": "mcp"}),
            ("cursor", {"mode": "cli", "permission": True}),
            ("antigravity", {"mode": "cli", "permission": True}),
            ("grok", {"mode": "mcp", "stop": True}),
            ("claude", {"mode": "cli", "delegated": True}),
        ):
            with self.subTest(agent=agent), self.assertRaises(runtime.Error):
                runtime.run(
                    dict(self.manifest, integrations={agent: policy}),
                    self.home,
                    self.state,
                )
        self.assertFalse(self.state.exists())

    def test_only_executable_token_in_owned_hook_is_rewritten(self):
        command = '"/private/.AskHuman-wrapped" __agent-hook codex activity'
        self.assertEqual(
            runtime.normalize_command(command, "/public/AskHuman"),
            "/public/AskHuman __agent-hook codex activity",
        )
        user = 'echo "user mentions /private/.AskHuman-wrapped __agent-hook"'
        self.assertEqual(runtime.normalize_command(user, "/public/AskHuman"), user)

    def test_hash_vector_and_matcher_status_timeout_preservation(self):
        group = {"matcher": "startup"}
        handler = {
            "type": "command",
            "command": "AskHuman __agent-hook codex start",
            "timeout": 0,
            "statusMessage": "running",
            "async": False,
        }
        import hashlib

        identity = {
            "event_name": "session_start",
            "matcher": "startup",
            "hooks": [
                {
                    "async": False,
                    "command": handler["command"],
                    "statusMessage": "running",
                    "timeout": 1,
                    "type": "command",
                }
            ],
        }
        expected = (
            "sha256:"
            + hashlib.sha256(
                json.dumps(identity, sort_keys=True, separators=(",", ":")).encode()
            ).hexdigest()
        )
        before = copy.deepcopy(handler)
        self.assertEqual(runtime.trusted_hash("SessionStart", group, handler), expected)
        self.assertEqual(handler, before)


if __name__ == "__main__":
    unittest.main()
