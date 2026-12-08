import importlib.util
import os
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path


def load_helper_module():
    """Load server/pty_login_helper.py with a stubbed winpty module for portable unit tests."""
    helper_path = Path(__file__).resolve().parent.parent / "server" / "pty_login_helper.py"
    if "winpty" not in sys.modules:
        stub = types.ModuleType("winpty")
        stub.PtyProcess = object
        sys.modules["winpty"] = stub

    spec = importlib.util.spec_from_file_location("pty_login_helper", helper_path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


helper = load_helper_module()


class PtyLoginHelperTests(unittest.TestCase):
    def test_strip_ansi_removes_csi_and_osc_sequences(self) -> None:
        raw = "\x1b]0;Antigravity\x07\x1b[32mSelect login method\x1b[0m"
        self.assertEqual(helper.strip_ansi(raw), "Select login method")

    def test_classify_submit_error_categories(self) -> None:
        self.assertIsNone(helper.classify_submit_error("Signed in successfully"))
        self.assertEqual(
            helper.classify_submit_error("Got an error: invalid_grant (expired code)"),
            "invalid_grant",
        )
        self.assertEqual(
            helper.classify_submit_error("Authentication failed: dial tcp timed out"),
            "network",
        )
        self.assertEqual(
            helper.classify_submit_error("Sign-in failed: unexpected server response"),
            "exchange_failed",
        )

    def test_build_ssh_env_sets_isolated_temp_and_ssh_vars(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            custom_temp = os.path.join(tmp, "custom-agy-temp")
            env = helper.build_ssh_env(custom_temp)
            self.assertEqual(env["SSH_CONNECTION"], "paseo")
            self.assertEqual(env["SSH_TTY"], "/dev/pts/0")
            self.assertEqual(env["TEMP"], custom_temp)
            self.assertEqual(env["TMP"], custom_temp)
            self.assertTrue(os.path.isdir(custom_temp))

    def test_log_event_baseline_and_detection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cwd = os.path.join(tmp, "auth-cwd")
            log_file = os.path.join(tmp, "cli-20261208.log")
            with open(log_file, "w", encoding="utf-8") as fh:
                fh.write(f"cwd={cwd}\napplyAuthResult: email=old@example.com\n")

            now = time.time()
            baseline = helper.count_events_in_cwd_logs(tmp, cwd, now - 60, helper.APPLY_AUTH_RE)
            self.assertEqual(baseline.get(log_file), 1)
            self.assertFalse(
                helper.has_new_log_event(tmp, cwd, baseline, now - 60, helper.APPLY_AUTH_RE)
            )

            with open(log_file, "a", encoding="utf-8") as fh:
                fh.write("applyAuthResult: email=new@example.com\n")

            self.assertTrue(
                helper.has_new_log_event(tmp, cwd, baseline, now - 60, helper.APPLY_AUTH_RE)
            )


if __name__ == "__main__":
    unittest.main()
