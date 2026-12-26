import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from synthos_setup import core


CANONICAL = """model = "gpt-6.2-sol"
model_provider = "synthos"

[model_providers.synthos]
name = "Synthos"
base_url = "https://synthos.example.invalid/v1"
env_key = "SYNTHOS_API_KEY"
wire_api = "responses"
"""
FAKE_KEY = "sk-example_abcd"


class TomlTests(unittest.TestCase):
    def merge(self, text):
        return core.merge_codex_toml(text, core.BASE_URL, core.DEFAULT_MODEL)

    def test_empty_file(self):
        self.assertEqual(self.merge(""), CANONICAL)

    def test_preserves_top_level_comments_and_table_keys(self):
        existing = (
            '# keep this\n"model"  = "old" # inline note\n'
            "model_provider = 'old'\nother = 3\n\n[project]\n"
            'model = "nested"\nmodel_provider = "nested-provider"\n'
        )
        updated = self.merge(existing)
        self.assertTrue(updated.startswith(
            '# keep this\n"model"  = "gpt-6.2-sol" # inline note\n'
            'model_provider = "synthos"\nother = 3\n\n[project]\n'
            'model = "nested"\nmodel_provider = "nested-provider"\n'
        ))

    def test_replaces_existing_provider_and_preserves_other_providers(self):
        other = '[model_providers.other]\nname = "Other"\n\n'
        existing = (
            other + '[ model_providers . "synthos" ] # outdated\n'
            'name = "Old"\nobsolete = true\n\n# Next section\n[features]\nextra = true\n'
        )
        updated = self.merge(existing)
        self.assertTrue(updated.startswith(CANONICAL.split("[model_providers")[0] + other))
        self.assertIn(CANONICAL[CANONICAL.index("[model_providers"):], updated)
        self.assertTrue(updated.endswith("\n# Next section\n[features]\nextra = true\n"))
        self.assertNotIn("obsolete", updated)
        self.assertEqual(self.merge(updated), updated)

    def test_multiline_strings_and_arrays_do_not_start_tables(self):
        literal = "literal = '''\n[model_providers.synthos]\nmodel = 'inside'\n'''\n"
        basic = 'instructions = """\n[[array]]\nmodel_provider = "inside"\nends with a quote""""\n'
        array = 'items = [\n  """\n[tables]\n""",\n  [42], # inline\n]\n'
        existing = literal + basic + array + 'model = "old"\n[[entries]]\nmodel = "nested"\n'
        updated = self.merge(existing)
        self.assertTrue(updated.startswith(literal + basic + array + 'model = "gpt-6.2-sol"\n'))
        self.assertLess(updated.index('model_provider = "synthos"'), updated.index("[[entries]]"))
        self.assertIn('[[entries]]\nmodel = "nested"\n', updated)

    def test_replaces_multiline_model_assignment(self):
        existing = 'model = """old\n[pretend]\nstill old""" # note\n[real]\nvalue = 2\n'
        updated = self.merge(existing)
        self.assertTrue(updated.startswith('model = "gpt-6.2-sol" # note\n'))
        self.assertNotIn("[pretend]", updated)
        self.assertIn("[real]\nvalue = 2\n", updated)

    def test_crlf_and_missing_final_newline(self):
        existing = '# unrelated\r\n[project]\r\nmodel = "table"'
        updated = self.merge(existing)
        self.assertTrue(updated.startswith('# unrelated\r\nmodel = "gpt-6.2-sol"\r\n'))
        self.assertIn('[project]\r\nmodel = "table"\r\n', updated)
        self.assertNotIn("\n", updated.replace("\r\n", ""))
        self.assertEqual(self.merge(updated), updated)

    def test_unknown_writer_error(self):
        with self.assertRaisesRegex(ValueError, "未知配置写入器"):
            core.writer_for(core.ConfigFile("~/test.toml", "toml", "unknown"))


class LocalFileTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=".")
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()

    def test_injected_windows_and_macos_paths(self):
        appdata = self.home / "roaming"
        windows = core.inspect_vscode_settings("win32", {"APPDATA": str(appdata)}, self.home)
        self.assertEqual(windows.path, appdata / "Code" / "User" / "settings.json")
        self.assertFalse(windows.exists)
        windows.path.parent.mkdir(parents=True)
        windows.path.write_text("{}", encoding="utf-8")
        self.assertTrue(core.inspect_vscode_settings("win32", {"APPDATA": str(appdata)}, self.home).exists)
        mac = core.inspect_vscode_settings("darwin", {}, self.home)
        self.assertEqual(mac.path, self.home / "Library" / "Application Support" / "Code" / "User" / "settings.json")
        self.assertIn("Developer: Reload Window", mac.hint)
        self.assertEqual(core.vscode_settings_path("linux", {}, self.home), self.home / ".config/Code/User/settings.json")
        self.assertEqual(core.codex_home({"CODEX_HOME": "~/alt-codex"}, self.home), self.home / "alt-codex")
        self.assertEqual(core.codex_home({}, self.home), self.home / ".codex")

    def test_backup_timestamp_and_collision(self):
        path = self.home / "config.toml"
        path.write_text("# before\n", encoding="utf-8")
        with patch.object(core, "datetime") as clock:
            clock.now.return_value.strftime.return_value = "20261218-010203"
            backups = [core.backup(path) for _ in range(3)]
        self.assertEqual(
            [saved.name for saved in backups],
            ["config.toml.20261218-010203.bak", "config.toml.20261218-010203-1.bak",
             "config.toml.20261218-010203-2.bak"],
        )
        self.assertTrue(all(saved.read_bytes() == path.read_bytes() for saved in backups))

    def test_config_write_uses_codex_home_and_preserves_mode(self):
        path = self.home / "codex-home" / "config.toml"
        path.parent.mkdir()
        original = b"# before\r\n"
        path.write_bytes(original)
        path.chmod(0o640)
        mode = stat.S_IMODE(path.stat().st_mode)
        agent = core.load_agents()["codex"]
        change, = core.plan_config(agent, core.BASE_URL, core.DEFAULT_MODEL, {"CODEX_HOME": str(path.parent)}, self.home)
        self.assertEqual(path.read_bytes(), original)
        saved = change.write()
        self.assertEqual(saved.read_bytes(), original)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode)
        self.assertNotIn(b"\n", path.read_bytes().replace(b"\r\n", b""))
        self.assertNotIn(FAKE_KEY, path.read_text(encoding="utf-8"))

    @unittest.skipIf(core.tomllib is None, "requires Python 3.11+ TOML validation")
    def test_bad_toml_does_not_write_or_back_up(self):
        path = self.home / ".codex" / "config.toml"
        path.parent.mkdir()
        path.write_text("invalid TOML\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "无法解析"):
            core.plan_config(core.load_agents()["codex"], core.BASE_URL, core.DEFAULT_MODEL, {}, self.home)
        self.assertEqual(path.read_text(encoding="utf-8"), "invalid TOML\n")
        self.assertEqual(list(path.parent.glob("*.bak")), [])

    def test_git_tree_refusal_and_exact_home_rc_exception(self):
        (self.home / ".git").mkdir()
        core.guard_key_path(self.home / ".zshrc", self.home)
        core.guard_key_path(self.home / ".bash_profile", self.home)
        for path in (self.home / "app/.zshrc", self.home / "app/.env", self.home / ".env"):
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "Git 工作树"):
                core.guard_key_path(path, self.home)

    @unittest.skipIf(os.name == "nt", "creating symlinks can require Windows Developer Mode")
    def test_git_worktree_symlink_refuses_before_writes(self):
        workspace = self.home / "project"
        workspace.mkdir()
        (workspace / ".git").write_text("gitdir: elsewhere", encoding="utf-8")
        target = workspace / ".zshrc"
        target.write_text("# unchanged\n", encoding="utf-8")
        (self.home / ".zshrc").symlink_to(target)
        with self.assertRaisesRegex(ValueError, "Git 工作树"):
            core.persist_api_key(FAKE_KEY, "darwin", self.home)
        self.assertEqual(target.read_text(encoding="utf-8"), "# unchanged\n")
        self.assertEqual(list(workspace.glob("*.bak")), [])

    @unittest.skipIf(os.name == "nt", "creating symlinks can require Windows Developer Mode")
    def test_rc_symlink_never_writes_vscode_settings(self):
        settings = core.vscode_settings_path("darwin", {}, self.home)
        settings.parent.mkdir(parents=True)
        settings.write_text("{}", encoding="utf-8")
        (self.home / ".zshrc").symlink_to(settings)
        with self.assertRaisesRegex(ValueError, "禁止向 VS Code"):
            core.persist_api_key(FAKE_KEY, "darwin", self.home)
        self.assertEqual(settings.read_text(encoding="utf-8"), "{}")
        self.assertEqual(list(settings.parent.glob("*.bak")), [])

    def test_updates_shell_block_with_backup_and_mode(self):
        zshrc = self.home / ".zshrc"
        old = (f"# keep\r\n{core.RC_START}\r\nexport SYNTHOS_API_KEY='sk-old'\r\n"
               f"{core.RC_END}\r\n# keep this too\r\n").encode()
        zshrc.write_bytes(old)
        zshrc.chmod(0o640)
        mode = stat.S_IMODE(zshrc.stat().st_mode)
        bash = self.home / ".bash_profile"
        bash.write_bytes(b"# keep")
        result = core.persist_api_key(FAKE_KEY, "darwin", self.home)
        self.assertEqual(len(result.backups), 2)
        self.assertEqual(result.backups[0].read_bytes(), old)
        expected = old.replace(b"sk-old", FAKE_KEY.encode())
        self.assertEqual(zshrc.read_bytes(), expected)
        self.assertEqual(stat.S_IMODE(zshrc.stat().st_mode), mode)
        self.assertIn(f"\nexport SYNTHOS_API_KEY='{FAKE_KEY}'\n", bash.read_text(encoding="utf-8"))
        self.assertIn('launchctl setenv SYNTHOS_API_KEY "$SYNTHOS_API_KEY"', result.instructions)
        self.assertNotIn(FAKE_KEY, result.instructions)
        self.assertEqual(core.persist_api_key(FAKE_KEY, "darwin", self.home).backups, ())

    def test_windows_setx_uses_list_and_no_shell(self):
        with patch.object(core.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as run:
            result = core.persist_api_key(FAKE_KEY, "win32", self.home)
        self.assertEqual(run.call_args.args[0], ["setx", "SYNTHOS_API_KEY", FAKE_KEY])
        self.assertFalse(run.call_args.kwargs["shell"])
        self.assertEqual(run.call_args.kwargs["timeout"], 10)
        self.assertNotIn(FAKE_KEY, result.instructions)

    def test_detection_falls_back_to_windows_code_cmd_after_timeout(self):
        path = self.home / "Programs/Microsoft VS Code/bin/code.cmd"
        path.parent.mkdir(parents=True)
        path.touch()
        results = [subprocess.TimeoutExpired("codex", 10),
                   subprocess.CompletedProcess([], 0, stdout="OpenAI.ChatGPT\n")]
        with patch.object(core.shutil, "which", side_effect=["codex", None]), patch.object(
            core, "_run", side_effect=results
        ) as run:
            result = core.detect(platform="win32", env={"LOCALAPPDATA": str(self.home)})
        self.assertIsNone(result.cli_version)
        self.assertTrue(result.extension_installed)
        self.assertEqual(run.call_args.args[0], [str(path), "--list-extensions"])


class GatewayTests(unittest.TestCase):
    def test_url_normalization(self):
        self.assertEqual(core.normalize_base_url("  https://synthos.example.invalid/v1///\n"), core.BASE_URL)
        for invalid in ("http://host/v1", "https://host", "https://host/v2", "https:///v1",
                        "https://host/v1?x=1", "https://host/v1#frag", "https://user@host/v1",
                        "https://host/ v1", "https://host:bad/v1"):
            with self.subTest(url=invalid), self.assertRaisesRegex(ValueError, "HTTPS"):
                core.normalize_base_url(invalid)

    def test_key_validation_and_masking(self):
        self.assertEqual(core.validate_key(f" \n{FAKE_KEY}\t"), FAKE_KEY)
        self.assertEqual(core.mask_key(FAKE_KEY), "sk-****abcd")
        self.assertEqual(core.mask_key("sk-a"), "sk-****")
        for invalid in ("sk-", "wrong", "sk-abc def", "sk-ab\nc", "sk-a.b", "sk-中文"):
            with self.subTest(key=invalid), self.assertRaisesRegex(ValueError, "API Key"):
                core.validate_key(invalid)

    @staticmethod
    def response(status, body, request_id):
        response = io.BytesIO(json.dumps(body, ensure_ascii=False).encode())
        response.status = status
        response.headers = {"X-Request-ID": request_id}
        return response

    def test_request_order_endpoints_and_minimal_payload(self):
        calls = []

        def opener(request, timeout):
            calls.append(request.get_method())
            self.assertEqual(timeout, 60)
            self.assertEqual(request.get_header("Authorization"), f"Bearer {FAKE_KEY}")
            if request.get_method() == "GET":
                self.assertEqual(request.full_url, f"{core.BASE_URL}/models")
                return self.response(200, {"data": [{"id": core.DEFAULT_MODEL}]}, "models-id")
            self.assertEqual(request.full_url, f"{core.BASE_URL}/responses")
            self.assertEqual(json.loads(request.data), {"model": core.DEFAULT_MODEL, "input": "ping", "max_output_tokens": 16})
            return self.response(200, {"id": "dummy-response"}, "responses-id")

        result = core.test_connectivity(core.BASE_URL, FAKE_KEY, core.DEFAULT_MODEL, opener)
        self.assertEqual(calls, ["GET", "POST"])
        self.assertTrue(result.ok)
        self.assertEqual(result.request_id, "responses-id")

    def test_http_error_mapping_and_request_id(self):
        for status in (401, 402, 403, 404, 429, 500, 503):
            with self.subTest(status=status):
                def opener(request, timeout):
                    body = io.BytesIO(b'{"error":{"message":"from gateway","code":"gateway_code"}}')
                    raise HTTPError(request.full_url, status, "error", {"x-request-id": "trace"}, body)

                result = core.test_connectivity(core.BASE_URL, FAKE_KEY, core.DEFAULT_MODEL, opener)
                self.assertFalse(result.ok)
                self.assertEqual(result.status, status)
                self.assertEqual(result.request_id, "trace")
                self.assertEqual(result.code, "gateway_code")
                self.assertIn(core.ERROR_GUIDE[min(status, 500)], result.message)
                self.assertIn("from gateway", result.message)

    def test_balance_mapping_and_redaction(self):
        for status, detail in ((403, "余额不足"), (429, "Insufficient balance")):
            with self.subTest(status=status):
                def opener(request, timeout):
                    body = {"error": {"message": f"{detail} {FAKE_KEY} " + "x" * 300, "code": FAKE_KEY}}
                    return self.response(status, body, FAKE_KEY)

                result = core.test_connectivity(core.BASE_URL, FAKE_KEY, core.DEFAULT_MODEL, opener)
                self.assertIn(core.ERROR_GUIDE[402], result.message)
                self.assertIn(detail, result.message)
                self.assertNotIn(FAKE_KEY, repr(result))
                self.assertEqual(len(result.message.split("网关消息：", 1)[1]), 200)

    def test_timeout_and_network_errors(self):
        for error, code in ((TimeoutError(), "timeout"), (URLError(TimeoutError()), "timeout"),
                            (URLError("proxy refused"), "network")):
            with self.subTest(code=code), patch.object(self, "response", side_effect=error) as opener:
                result = core.test_connectivity(core.BASE_URL, FAKE_KEY, core.DEFAULT_MODEL, opener)
                self.assertEqual(result.message, core.ERROR_GUIDE[code])
                self.assertEqual(result.code, code)

    def test_missing_model_avoids_post(self):
        with patch.object(self, "response", return_value=self.response(200, {"data": [{"id": "other"}]}, "trace")) as opener:
            result = core.test_connectivity(core.BASE_URL, FAKE_KEY, core.DEFAULT_MODEL, opener)
        self.assertEqual(opener.call_count, 1)
        self.assertEqual(result.code, "model_not_listed")
        self.assertIn(core.ERROR_GUIDE[404], result.message)

    def test_import_does_not_open_socket(self):
        source = (
            "import urllib.request\n"
            "from unittest.mock import patch\n"
            "with patch('socket.socket', side_effect=AssertionError('socket opened')) as socket:\n"
            "    import synthos_setup.core\n"
            "    socket.assert_not_called()\n"
        )
        subprocess.run([sys.executable, "-c", source], check=True, timeout=10)


if __name__ == "__main__":
    unittest.main()
