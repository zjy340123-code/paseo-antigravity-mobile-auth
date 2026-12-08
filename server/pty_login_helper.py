import argparse
import glob
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from winpty import PtyProcess

ANSI_OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
ANSI_CSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
ANSI_SINGLE_RE = re.compile(r"\x1b[@-_]")
OAUTH_URL_RE = re.compile(r"https://accounts\.google\.com/o/oauth2/[^\s\u2500-\u257f\"'<>]+")
APPLY_AUTH_RE = re.compile(r"applyAuthResult:\s*email=([^,\s]+)")
LOGOUT_LOG_RE = re.compile(r"Logging out current user")


def strip_ansi(text: str) -> str:
    text = ANSI_OSC_RE.sub("", text)
    text = ANSI_CSI_RE.sub("", text)
    text = ANSI_SINGLE_RE.sub("", text)
    return text


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def build_ssh_env(temp_dir: str | None = None) -> dict[str, str]:
    env = os.environ.copy()
    env["SSH_CONNECTION"] = "paseo"
    env["SSH_TTY"] = "/dev/pts/0"
    resolved_temp = (temp_dir or os.environ.get("AGY_MOBILE_AUTH_TEMP_DIR") or "").strip()
    if not resolved_temp:
        resolved_temp = os.path.join(tempfile.gettempdir(), "antigravity-mobile-auth")
    os.makedirs(resolved_temp, exist_ok=True)
    env["TEMP"] = resolved_temp
    env["TMP"] = resolved_temp
    return env


def terminate_pty(proc: PtyProcess) -> None:
    pid = getattr(proc, "pid", None)
    try:
        if proc.isalive():
            proc.terminate(force=True)
    except Exception:
        pass
    if pid:
        try:
            subprocess.run(
                ["taskkill.exe", "/PID", str(pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=0x08000000,
                timeout=4,
            )
        except Exception:
            pass


def count_events_in_cwd_logs(
    log_dir: str,
    cwd: str,
    min_mtime: float,
    pattern: re.Pattern[str],
) -> dict[str, int]:
    """统计启动前近期日志里同一 CWD 的特定事件次数，避免把旧日志当成新事件。"""
    counts: dict[str, int] = {}
    cwd_low = cwd.lower()
    paths = sorted(glob.glob(os.path.join(log_dir, "cli-*.log")), key=os.path.getmtime, reverse=True)[:20]
    for path in paths:
        try:
            if os.path.getmtime(path) < min_mtime:
                break
            with open(path, encoding="utf-8", errors="replace") as fh:
                text = fh.read()
            if cwd_low not in text.lower():
                continue
            counts[path] = len(pattern.findall(text))
        except OSError:
            continue
    return counts


def has_new_log_event(
    log_dir: str,
    cwd: str,
    baseline: dict[str, int],
    min_mtime: float,
    pattern: re.Pattern[str],
) -> bool:
    cwd_low = cwd.lower()
    paths = sorted(glob.glob(os.path.join(log_dir, "cli-*.log")), key=os.path.getmtime, reverse=True)[:20]
    for path in paths:
        try:
            if os.path.getmtime(path) < min_mtime:
                break
            with open(path, encoding="utf-8", errors="replace") as fh:
                text = fh.read()
            if cwd_low not in text.lower():
                continue
            if len(pattern.findall(text)) > baseline.get(path, 0):
                return True
        except OSError:
            continue
    return False


def classify_submit_error(clean_post: str) -> str | None:
    low = clean_post.lower()
    markers = (
        "got an error:",
        "sign-in failed",
        "authentication failed",
        "invalid_grant",
        "oauth callback error",
        "malformed auth code",
        "authorization code is required",
        "invalid state parameter",
        "press any key to go back",
    )
    if not any(m in low for m in markers):
        return None
    if any(k in low for k in ("invalid_grant", "malformed", "bad request", "expired", "invalid", "state parameter")):
        return "invalid_grant"
    if any(k in low for k in ("dial tcp", "no such host", "timed out", "timeout", "connection", "eof", "tls")):
        return "network"
    return "exchange_failed"


def start_pty_reader(
    proc: PtyProcess,
    stop_event: threading.Event,
    on_clean_chunk,
) -> threading.Thread:
    def reader_loop() -> None:
        raw_tail = ""
        while not stop_event.is_set():
            try:
                chunk = proc.read(8192)
            except EOFError:
                break
            except Exception:
                time.sleep(0.05)
                continue
            if not chunk:
                time.sleep(0.05)
                continue
            raw_tail += chunk
            cleaned = strip_ansi(raw_tail)
            raw_tail = ""
            on_clean_chunk(cleaned)

    thread = threading.Thread(target=reader_loop, daemon=True)
    thread.start()
    return thread


def run_login(args: argparse.Namespace) -> int:
    os.makedirs(args.cwd, exist_ok=True)
    started_at = time.time()
    baseline_logs = count_events_in_cwd_logs(args.log_dir, args.cwd, started_at - 120, APPLY_AUTH_RE)

    proc = PtyProcess.spawn([args.agy_exe], cwd=args.cwd, env=build_ssh_env(args.temp_dir), dimensions=(40, 1200))

    buf_lock = threading.Lock()
    state = {
        "clean_all": "",
        "clean_post": "",
        "collecting_post": False,
        "sent_enter": False,
        "ready_emitted": False,
        "auth_url": "",
    }
    stop_event = threading.Event()
    ready_event = threading.Event()

    def select_google_oauth() -> None:
        time.sleep(0.35)
        if not stop_event.is_set() and proc.isalive():
            try:
                proc.write("\r")
            except Exception:
                pass

    def on_clean_chunk(cleaned: str) -> None:
        with buf_lock:
            state["clean_all"] += cleaned
            if state["collecting_post"]:
                state["clean_post"] += cleaned
            clean_all = state["clean_all"]

            if not state["sent_enter"] and "Select login method" in clean_all:
                state["sent_enter"] = True
                threading.Thread(target=select_google_oauth, daemon=True).start()

            if state["sent_enter"] and not state["ready_emitted"]:
                if "paste it below" in clean_all.lower() or "authorization code" in clean_all.lower():
                    for match in OAUTH_URL_RE.finditer(clean_all):
                        cand = match.group(0)
                        if "state=" in cand and "redirect_uri=" in cand:
                            state["auth_url"] = cand
                            state["ready_emitted"] = True
                            ready_event.set()
                            break

    start_pty_reader(proc, stop_event, on_clean_chunk)

    try:
        if not ready_event.wait(timeout=20.0):
            emit({"event": "error", "reason": "start_timeout"})
            return 1

        with buf_lock:
            auth_url = state["auth_url"]
        emit({"event": "ready", "auth_url": auth_url})

        cmd_queue: list[dict] = []
        cmd_event = threading.Event()

        def stdin_loop() -> None:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except Exception:
                    continue
                with buf_lock:
                    cmd_queue.append(msg)
                cmd_event.set()
            with buf_lock:
                cmd_queue.append({"cmd": "eof"})
            cmd_event.set()

        threading.Thread(target=stdin_loop, daemon=True).start()

        deadline = started_at + args.ttl_sec + 20
        submit_cmd: dict | None = None
        while time.time() < deadline:
            if not proc.isalive():
                emit({"event": "error", "reason": "pty_exited"})
                return 1
            if cmd_event.wait(timeout=0.25):
                with buf_lock:
                    msg = cmd_queue.pop(0) if cmd_queue else None
                    if not cmd_queue:
                        cmd_event.clear()
                if not msg or msg.get("cmd") in ("cancel", "eof"):
                    emit({"event": "cancelled"})
                    return 0
                if msg.get("cmd") == "submit":
                    submit_cmd = msg
                    break
        else:
            emit({"event": "error", "reason": "ttl_expired"})
            return 1

        code = re.sub(r"[\x00-\x1f\x7f]", "", str(submit_cmd.get("code") or "")).strip()
        if not code:
            emit({"event": "failed", "reason": "empty_code"})
            return 1

        with buf_lock:
            state["clean_post"] = ""
            state["collecting_post"] = True

        proc.write("\x1b[200~" + code + "\x1b[201~")
        time.sleep(0.25)
        proc.write("\r")

        submit_deadline = time.time() + 60.0
        while time.time() < submit_deadline:
            with buf_lock:
                clean_post = state["clean_post"]
            err_reason = classify_submit_error(clean_post)
            if err_reason:
                time.sleep(0.25)
                emit({"event": "failed", "reason": err_reason})
                return 1
            if has_new_log_event(args.log_dir, args.cwd, baseline_logs, started_at - 2, APPLY_AUTH_RE):
                time.sleep(1.0)
                emit({"event": "authenticated"})
                return 0
            if not proc.isalive():
                if has_new_log_event(args.log_dir, args.cwd, baseline_logs, started_at - 2, APPLY_AUTH_RE):
                    emit({"event": "authenticated"})
                    return 0
                emit({"event": "failed", "reason": "pty_exited"})
                return 1
            time.sleep(0.25)

        emit({"event": "failed", "reason": "timeout"})
        return 1
    finally:
        stop_event.set()
        terminate_pty(proc)


def run_logout(args: argparse.Namespace) -> int:
    os.makedirs(args.cwd, exist_ok=True)
    started_at = time.time()
    baseline_logs = count_events_in_cwd_logs(args.log_dir, args.cwd, started_at - 120, LOGOUT_LOG_RE)

    proc = PtyProcess.spawn([args.agy_exe], cwd=args.cwd, env=build_ssh_env(args.temp_dir), dimensions=(40, 1200))

    buf_lock = threading.Lock()
    state = {
        "clean_all": "",
        "clean_post": "",
        "collecting_post": False,
        "trust_sent": False,
    }
    stop_event = threading.Event()

    def on_clean_chunk(cleaned: str) -> None:
        with buf_lock:
            state["clean_all"] += cleaned
            if state["collecting_post"]:
                state["clean_post"] += cleaned

    start_pty_reader(proc, stop_event, on_clean_chunk)

    try:
        total_budget = max(8.0, min(float(args.ttl_sec), 25.0))
        overall_deadline = started_at + total_budget
        ready_deadline = min(overall_deadline, started_at + 12.0)

        tui_ready = False
        while time.time() < ready_deadline:
            with buf_lock:
                clean_all = state["clean_all"]
                trust_sent = state["trust_sent"]
            if "Select login method" in clean_all:
                emit({"event": "already_logged_out"})
                return 0
            if not trust_sent and "Do you trust the contents of this project?" in clean_all:
                with buf_lock:
                    state["trust_sent"] = True
                time.sleep(0.25)
                if proc.isalive():
                    proc.write("\r")
            if "? for shortcuts" in clean_all:
                tui_ready = True
                break
            if not proc.isalive():
                emit({"event": "failed", "reason": "pty_exited"})
                return 1
            time.sleep(0.15)

        if not tui_ready:
            with buf_lock:
                clean_all = state["clean_all"]
            if "Select login method" in clean_all:
                emit({"event": "already_logged_out"})
                return 0
            emit({"event": "failed", "reason": "ready_timeout"})
            return 1

        time.sleep(0.3)
        with buf_lock:
            state["clean_post"] = ""
            state["collecting_post"] = True

        proc.write("/logout")
        popup_deadline = min(overall_deadline, time.time() + 2.0)
        time.sleep(0.35)
        while time.time() < popup_deadline:
            with buf_lock:
                clean_post_low = state["clean_post"].lower()
            if "/logout" in clean_post_low or "log out" in clean_post_low:
                break
            time.sleep(0.1)

        if not proc.isalive():
            emit({"event": "failed", "reason": "pty_exited"})
            return 1
        proc.write("\r")

        while time.time() < overall_deadline:
            with buf_lock:
                clean_post = state["clean_post"]
            if "Select login method" in clean_post:
                time.sleep(0.5)
                emit({"event": "logged_out"})
                return 0
            if has_new_log_event(args.log_dir, args.cwd, baseline_logs, started_at - 2, LOGOUT_LOG_RE):
                time.sleep(0.5)
                emit({"event": "logged_out"})
                return 0
            if not proc.isalive():
                if has_new_log_event(args.log_dir, args.cwd, baseline_logs, started_at - 2, LOGOUT_LOG_RE):
                    emit({"event": "logged_out"})
                    return 0
                emit({"event": "failed", "reason": "pty_exited"})
                return 1
            time.sleep(0.2)

        emit({"event": "failed", "reason": "logout_timeout"})
        return 1
    finally:
        stop_event.set()
        terminate_pty(proc)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["login", "logout"], default="login")
    parser.add_argument("--agy-exe", required=True)
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--log-dir", required=True)
    parser.add_argument("--temp-dir", default="")
    parser.add_argument("--ttl-sec", type=int, default=300)
    args = parser.parse_args()

    if args.mode == "logout":
        return run_logout(args)
    return run_login(args)


if __name__ == "__main__":
    sys.exit(main())
