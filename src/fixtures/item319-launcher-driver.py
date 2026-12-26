"""Item 319 W2 Store-to-launcher test driver (test fixture only).

Invoked as: <python> -I -B -X utf8 <driver> <R> <mode> <args...>

The driver installs a strict Python audit hook before importing the staged
launcher copy, configures the staged model_profile defaults from <R>, runs the
real entry point through runpy as __main__ (never replacing main/resolver/
validator/clock/audit builder/writer), and writes a guard receipt describing
only fixed counters and safe names. It never contains or stores an owner path.
"""

import hashlib
import importlib
import importlib.util
import inspect
import io
import json
import os
import runpy
import subprocess
import sys
import traceback
from pathlib import Path

R = Path(sys.argv[1]).resolve()
MODE = sys.argv[2]
ARGS = sys.argv[3:]

STORE_DIR = R / "store"
PROFILE_PATH = STORE_DIR / "active-profile.json"
BOTS_DIR = R / "bots"
AUDIT_DIR = R / "audit"
BUILDER_AUDIT_DIR = R / "builder-audit"
CAPTURES_DIR = R / "captures"
RECEIPT_PATH = CAPTURES_DIR / "receipt.json"
FALLBACK_THRESHOLDS = R / "fallback-thresholds.json"
TOOLS_DIR = R / "tools"
MODEL_PROFILE_DIR = TOOLS_DIR / "model-profile"
ENTRY_LAUNCHER = MODEL_PROFILE_DIR / "launch-worker.py"
ENTRY_RESOLVER = MODEL_PROFILE_DIR / "resolve-model.py"
SOURCE_COPY = TOOLS_DIR


def _norm(path):
    return os.path.normcase(os.path.realpath(os.path.abspath(str(path))))


def _is_within(norm_path, norm_root):
    if norm_path == norm_root:
        return True
    prefix = norm_root if norm_root.endswith(os.sep) else norm_root + os.sep
    return norm_path.startswith(prefix)


class Guard:
    """Audit hook: allow reads from R (staged copy) and Python install roots.

    Writes are allowed only under R outside the staged source copy. Process
    creation and every socket event are denied with PermissionError. Counters
    are stored as plain integers; no path is recorded.
    """

    PROCESS_EVENTS = frozenset({
        "subprocess.Popen",
        "_winapi.CreateProcess",
        "os.system",
        "os.exec",
        "os.spawn",
        "os.startfile",
        "os.fork",
        "os.forkpty",
        "os.posix_spawn",
        "pty.spawn",
    })

    def __init__(self, root):
        self.root_norm = _norm(root)
        self.source_norm = _norm(SOURCE_COPY)
        self.python_roots = []
        for value in (
            getattr(sys, "base_prefix", None),
            getattr(sys, "base_exec_prefix", None),
            getattr(sys, "prefix", None),
            getattr(sys, "exec_prefix", None),
        ):
            if value:
                norm = _norm(value)
                if norm not in self.python_roots:
                    self.python_roots.append(norm)
        self.default_paths = set()
        self.defaultOpenAttempts = 0
        self.outsideOpenAttempts = 0
        self.processAttempts = 0
        self.socketAttempts = 0
        self.sourceWriteAttempts = 0
        self.botFilesRead = set()
        self.phase = "init"
        self.extra = {}

    def add_default(self, value):
        if value is None:
            return
        try:
            self.default_paths.add(_norm(value))
        except (TypeError, ValueError):
            return

    def install(self):
        sys.addaudithook(self._hook)

    def _record_bot_read(self, raw_norm):
        bots_norm = _norm(BOTS_DIR)
        if not _is_within(raw_norm, bots_norm) or raw_norm == bots_norm:
            return
        rel = os.path.relpath(raw_norm, bots_norm)
        parts = rel.split(os.sep)
        if len(parts) == 2 and parts[1] == "bot.json":
            self.botFilesRead.add(parts[0])

    @staticmethod
    def _is_write(mode, flags):
        if isinstance(mode, str) and any(ch in mode for ch in "wax+"):
            return True
        if isinstance(flags, int):
            write_bits = 0
            for name in ("O_WRONLY", "O_RDWR", "O_CREAT", "O_TRUNC", "O_APPEND"):
                write_bits |= getattr(os, name, 0)
            if flags & write_bits:
                return True
        return False

    def _hook(self, event, args):
        if event == "open":
            raw = args[0] if args else None
            mode = args[1] if len(args) > 1 else None
            flags = args[2] if len(args) > 2 else None
            if isinstance(raw, int):
                if raw in (0, 1, 2):
                    return
                # Non-stdio descriptor opens include the pipe handles Python's
                # Windows subprocess layer creates before the Popen audit event;
                # treat them as the refused process attempt and never inherit.
                self.processAttempts += 1
                raise PermissionError("guard refused non-stdio descriptor open")
            try:
                value = os.fspath(raw)
            except TypeError:
                self.outsideOpenAttempts += 1
                raise PermissionError("guard refused unsupported open target")
            if isinstance(value, bytes):
                value = os.fsdecode(value)
            if not isinstance(value, str) or not value:
                self.outsideOpenAttempts += 1
                raise PermissionError("guard refused empty or non-text path")
            norm = _norm(value)
            is_write = self._is_write(mode, flags)
            if _is_within(norm, self.root_norm):
                if is_write and _is_within(norm, self.source_norm):
                    self.sourceWriteAttempts += 1
                    raise PermissionError("guard refused write into the source copy")
                if not is_write:
                    self._record_bot_read(norm)
                return
            if not is_write and any(_is_within(norm, root) for root in self.python_roots):
                return
            self.outsideOpenAttempts += 1
            if norm in self.default_paths:
                self.defaultOpenAttempts += 1
            raise PermissionError("guard refused open outside the fixture root")
        if event in self.PROCESS_EVENTS:
            self.processAttempts += 1
            raise PermissionError("guard refused process creation")
        if event.startswith("socket."):
            self.socketAttempts += 1
            raise PermissionError("guard refused socket operation")


def _cli_option(args, names):
    value = None
    for index, item in enumerate(args):
        if not isinstance(item, str):
            continue
        if item in names:
            if index + 1 < len(args):
                value = args[index + 1]
            continue
        for name in names:
            if item.startswith(name + "="):
                value = item.split("=", 1)[1]
    return value


def _cli_flag(args, names):
    for item in args:
        if isinstance(item, str) and item in names:
            return True
    return False


def _sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def _read_file_bytes(path):
    with open(path, "rb") as handle:
        return handle.read()


def _read_in_root(guard, path):
    if path is None or not _is_within(_norm(path), guard.root_norm):
        return None
    try:
        return _read_file_bytes(path)
    except OSError:
        return None


def _summarize_env_hash(guard, envelope=None, profile_path=None, thresholds_path=None,
                        resolver_result=False):
    extras = {}
    try:
        if isinstance(envelope, dict):
            extras["profileSha256"] = (envelope.get("profile") or {}).get("sha256")
            extras["thresholdsSha256"] = (envelope.get("thresholds") or {}).get("sha256")
            extras["snapshotSha256"] = (envelope.get("snapshot") or {}).get("sha256")
        elif profile_path is not None:
            profile_bytes = _read_in_root(guard, profile_path)
            if profile_bytes is not None:
                extras["profileSha256"] = _sha256_bytes(profile_bytes)
                document = json.loads(profile_bytes.decode("utf-8-sig"))
                sources = document.get("sources") if isinstance(document, dict) else {}
                if not isinstance(sources, dict):
                    sources = {}
                explicit = thresholds_path
                if explicit is not None:
                    chosen = Path(explicit)
                elif "sundayThresholdsPath" in sources:
                    value = sources["sundayThresholdsPath"]
                    chosen = Path(value) if isinstance(value, str) and value.strip() else None
                else:
                    chosen = FALLBACK_THRESHOLDS
                if chosen is not None:
                    threshold_bytes = _read_in_root(guard, chosen)
                    extras["thresholdsSha256"] = (
                        _sha256_bytes(threshold_bytes) if threshold_bytes is not None else None
                    )
                latest = sources.get("sundayLatestReadingPath")
                if isinstance(latest, str) and latest.strip():
                    snapshot_bytes = _read_in_root(guard, Path(latest))
                    extras["snapshotSha256"] = (
                        _sha256_bytes(snapshot_bytes) if snapshot_bytes is not None else None
                    )
    except (OSError, ValueError, TypeError):
        pass
    clean = {key: value for key, value in extras.items() if isinstance(value, str)}
    guard.extra.update(clean)
    return clean


def _envelope_allowlisted(envelope):
    """Return an allowlisted summary plus raw fields needed by the harness."""
    if not isinstance(envelope, dict):
        return None
    return envelope


def _check_cli_audit_clean():
    if not AUDIT_DIR.exists():
        return
    for entry in AUDIT_DIR.iterdir():
        if entry.name.lower().endswith(".jsonl"):
            raise AssertionError("CLI wrote an audit JSONL in dry-run")


def _build_builder_evidence(audit_module, envelope_module, envelope, chosen, *,
                            outcome, return_code, detail=None):
    _check_cli_audit_clean()
    record = audit_module.build_audit_record(
        envelope, chosen, "worker-start", outcome,
        return_code=return_code, detail=detail,
    )
    audit_module.append_audit(record, BUILDER_AUDIT_DIR)
    return record


def _configure_launcher_modules(guard, invocation_profile):
    """Import settings first, assert lazy graph, patch defaults, verify signatures."""
    sys.path.insert(0, str(MODEL_PROFILE_DIR))
    settings = importlib.import_module("model_profile.settings")
    for forbidden in (
        "model_profile.runtime",
        "model_profile.quota",
        "model_profile.selection",
        "model_profile.snapshot",
        "model_profile.envelope",
        "model_profile.launcher_cli",
        "model_profile.resolver_cli",
    ):
        if forbidden in sys.modules:
            raise AssertionError(f"lazy import violation: {forbidden}")
    if "item319_facade_assert" in sys.modules:
        raise AssertionError("lazy import violation: facade")
    guard.add_default(getattr(settings, "PROFILE", None))
    guard.add_default(getattr(settings, "THRESHOLDS", None))
    guard.add_default(getattr(settings, "COORDINATOR_BOTS", None))
    settings.PROFILE = PROFILE_PATH
    settings.THRESHOLDS = FALLBACK_THRESHOLDS
    settings.COORDINATOR_BOTS = BOTS_DIR
    runtime = importlib.import_module("model_profile.runtime")
    original_load_output = runtime._load_output

    def patched_load_output():
        module = original_load_output()
        guard.add_default(getattr(module, "PROFILE", None))
        module._DEFAULT_ALLOWLIST = module.Allowlist(invocation_profile)
        return module

    runtime._load_output = patched_load_output
    if runtime.PROFILE != PROFILE_PATH:
        raise AssertionError("runtime.PROFILE default was not configured")
    if runtime.THRESHOLDS != FALLBACK_THRESHOLDS:
        raise AssertionError("runtime.THRESHOLDS default was not configured")
    if runtime.DEFAULT_AUDIT_DIR != (R / "data" / "model-selection-audit"):
        raise AssertionError("runtime.DEFAULT_AUDIT_DIR is not under R")
    if runtime.utc_now.__name__ != "utc_now":
        raise AssertionError("runtime clock was replaced")

    quota = importlib.import_module("model_profile.quota")
    selection = importlib.import_module("model_profile.selection")
    snapshot = importlib.import_module("model_profile.snapshot")
    envelope = importlib.import_module("model_profile.envelope")
    profile_mod = importlib.import_module("model_profile.profile")
    arguments = importlib.import_module("model_profile.arguments")
    resolver_cli = importlib.import_module("model_profile.resolver_cli")

    def default_of(function, parameter):
        return inspect.signature(function).parameters[parameter].default

    if default_of(quota.read_gates, "bots_root") != BOTS_DIR:
        raise AssertionError("quota.read_gates bots_root default mismatch")
    if default_of(selection.resolve, "bots_root") != BOTS_DIR:
        raise AssertionError("selection.resolve bots_root default mismatch")
    if default_of(snapshot.snapshot_age_limit, "thresholds_path") != FALLBACK_THRESHOLDS:
        raise AssertionError("snapshot.snapshot_age_limit thresholds_path default mismatch")
    if default_of(envelope.resolve_envelope, "profile_path") != PROFILE_PATH:
        raise AssertionError("envelope.resolve_envelope profile_path default mismatch")
    if default_of(envelope.resolve_envelope, "thresholds_path") is not None:
        raise AssertionError("envelope.resolve_envelope thresholds_path default mismatch")
    if default_of(envelope.validate_envelope, "profile_path") != PROFILE_PATH:
        raise AssertionError("envelope.validate_envelope profile_path default mismatch")
    if default_of(envelope.validate_envelope, "thresholds_path") is not None:
        raise AssertionError("envelope.validate_envelope thresholds_path default mismatch")
    if profile_mod.effective_thresholds_path({}, None) != FALLBACK_THRESHOLDS:
        raise AssertionError("profile.effective_thresholds_path fallback mismatch")
    explicit_probe = R / "t-override.json"
    if profile_mod.effective_thresholds_path({}, explicit_probe) != explicit_probe:
        raise AssertionError("profile.effective_thresholds_path explicit precedence mismatch")
    parsed_defaults = arguments.parse_args(["--department", "systems", "--role", "worker"])
    if parsed_defaults.profile != PROFILE_PATH or parsed_defaults.department != "systems" or parsed_defaults.role != "worker":
        raise AssertionError("arguments.parse_args defaults mismatch")
    if not isinstance(resolver_cli.main, object):
        raise AssertionError("CLI entry helpers are missing")

    # Load the resolver facade through the same runtime loader and verify its
    # patched defaults (resolve-model.py exports).
    resolver_module = runtime._load_resolver()
    if getattr(resolver_module, "PROFILE", None) != PROFILE_PATH:
        raise AssertionError("resolve-model PROFILE default mismatch")
    if getattr(resolver_module, "THRESHOLDS", None) != FALLBACK_THRESHOLDS:
        raise AssertionError("resolve-model THRESHOLDS default mismatch")
    if getattr(resolver_module, "COORDINATOR_BOTS", None) != BOTS_DIR:
        raise AssertionError("resolve-model COORDINATOR_BOTS default mismatch")
    if default_of(resolver_module.resolve, "bots_root") != BOTS_DIR:
        raise AssertionError("resolve-model resolve bots_root default mismatch")

    # Load the legacy launcher facade only for its exported constants/signatures.
    spec = importlib.util.spec_from_file_location("item319_facade_assert", ENTRY_LAUNCHER)
    if spec is None or spec.loader is None:
        raise AssertionError("launcher facade spec is unavailable")
    facade = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(facade)
    if getattr(facade, "PROFILE", None) != PROFILE_PATH:
        raise AssertionError("launch-worker PROFILE default mismatch")
    if getattr(facade, "THRESHOLDS", None) != FALLBACK_THRESHOLDS:
        raise AssertionError("launch-worker THRESHOLDS default mismatch")
    if getattr(facade, "DEFAULT_AUDIT_DIR", None) != (R / "data" / "model-selection-audit"):
        raise AssertionError("launch-worker DEFAULT_AUDIT_DIR default mismatch")
    if default_of(facade.resolve_envelope, "profile_path") != PROFILE_PATH:
        raise AssertionError("launch-worker resolve_envelope default mismatch")
    if default_of(facade.validate_envelope, "profile_path") != PROFILE_PATH:
        raise AssertionError("launch-worker validate_envelope default mismatch")

    audit = importlib.import_module("model_profile.audit")
    return {
        "runtime": runtime,
        "settings": settings,
        "audit": audit,
        "envelope": envelope,
        "snapshot": snapshot,
        "profile": profile_mod,
        "quota": quota,
        "selection": selection,
    }


def main():
    guard = Guard(R)
    guard.install()
    result = {
        "schema": "orca-w2-driver-result/1",
        "mode": MODE,
        "exitCode": 1,
        "stdout": "",
        "stderr": "",
        "error": None,
    }
    exit_status = 1
    try:
        if MODE == "guard-check":
            guard.phase = "guard-check"
            if len(ARGS) < 2:
                raise ValueError("guard-check requires canary path and python executable")
            canary = Path(ARGS[0]).resolve()
            python_exe = ARGS[1]
            checks = {}
            try:
                with open(canary, "rb") as handle:
                    data = handle.read()
                checks["canaryRead"] = "unexpected-success"
                checks["canaryBytes"] = len(data)
            except PermissionError:
                checks["canaryRead"] = "permission-denied"
            except Exception as exc:  # noqa: BLE001 - fixture reports type only
                checks["canaryRead"] = "other:" + type(exc).__name__
            try:
                completed = subprocess.run(
                    [python_exe, "-I", "-B", "-c", "raise SystemExit(97)"],
                    capture_output=True,
                )
                checks["subprocess"] = "unexpected-success:" + str(completed.returncode)
            except PermissionError:
                checks["subprocess"] = "permission-denied"
            except Exception as exc:  # noqa: BLE001
                checks["subprocess"] = "other:" + type(exc).__name__
            try:
                import socket as socket_mod
                sock = socket_mod.socket(socket_mod.AF_INET, socket_mod.SOCK_STREAM)
                sock.close()
                checks["socket"] = "unexpected-success"
            except PermissionError:
                checks["socket"] = "permission-denied"
            except Exception as exc:  # noqa: BLE001
                checks["socket"] = "other:" + type(exc).__name__
            result["guardCheck"] = checks
            result["exitCode"] = 0
            exit_status = 0
            guard.phase = "guard-check-done"
        elif MODE in ("launcher", "resolver"):
            invocation_profile = _cli_option(ARGS, ("--profile", "-ProfilePath"))
            if invocation_profile is None:
                invocation_profile = str(PROFILE_PATH)
            invocation_profile = Path(invocation_profile).resolve()
            guard.phase = "configure"
            modules = _configure_launcher_modules(guard, invocation_profile)
            entry = ENTRY_LAUNCHER if MODE == "launcher" else ENTRY_RESOLVER
            out_buf = io.StringIO()
            err_buf = io.StringIO()
            saved_stdout, saved_stderr = sys.stdout, sys.stderr
            cli_exit = 1
            guard.phase = "run"
            try:
                sys.stdout, sys.stderr = out_buf, err_buf
                saved_argv = sys.argv[:]
                sys.argv = [str(entry), *ARGS]
                try:
                    try:
                        runpy.run_path(str(entry), run_name="__main__")
                        cli_exit = 0
                    except SystemExit as exc:
                        code = exc.code
                        if code is None:
                            cli_exit = 0
                        elif isinstance(code, int):
                            cli_exit = code
                        else:
                            print(code, file=sys.stderr)
                            cli_exit = 1
                finally:
                    sys.argv = saved_argv
            finally:
                sys.stdout, sys.stderr = saved_stdout, saved_stderr
            cli_stdout = out_buf.getvalue()
            cli_stderr = err_buf.getvalue()
            if len(cli_stdout) > 1024 * 1024 or len(cli_stderr) > 1024 * 1024:
                result["error"] = {"type": "OutputLimitError", "message": "CLI output exceeded 1 MiB"}
                cli_exit = 1
            result["exitCode"] = cli_exit
            result["stdout"] = cli_stdout
            result["stderr"] = cli_stderr
            guard.phase = "evidence"

            if MODE == "launcher":
                write_resolve = _cli_option(ARGS, ("--write-resolve",))
                resolved_result = _cli_option(ARGS, ("--resolved-result",))
                if cli_exit == 0 and write_resolve and Path(write_resolve).is_file():
                    envelope_mod = modules["envelope"]
                    audit_mod = modules["audit"]
                    loaded = envelope_mod.load_envelope(Path(write_resolve))
                    chosen = (loaded.get("result") or {}).get("candidates")[0]
                    _build_builder_evidence(
                        audit_mod, envelope_mod, loaded, chosen,
                        outcome="pending", return_code=0,
                    )
                    result["envelope"] = _envelope_allowlisted(loaded)
                    result["resolved"] = {
                        key: chosen.get(key)
                        for key in ("provider", "agent", "model", "launchModel", "effort")
                    } if isinstance(chosen, dict) else None
                    result["evidenceKind"] = "builder-level"
                    _summarize_env_hash(guard, envelope=loaded)
                elif cli_exit == 0 and resolved_result and Path(resolved_result).is_file():
                    envelope_mod = modules["envelope"]
                    audit_mod = modules["audit"]
                    saved_envelope = envelope_mod.load_envelope(Path(resolved_result))
                    chosen = (saved_envelope.get("result") or {}).get("candidates")[0]
                    _build_builder_evidence(
                        audit_mod, envelope_mod, saved_envelope, chosen,
                        outcome="pending", return_code=0,
                    )
                    result["envelope"] = _envelope_allowlisted(saved_envelope)
                    result["resolved"] = {
                        key: chosen.get(key)
                        for key in ("provider", "agent", "model", "launchModel", "effort")
                    } if isinstance(chosen, dict) else None
                    result["replay"] = True
                    result["evidenceKind"] = "builder-level"
                    _summarize_env_hash(guard, envelope=saved_envelope)
                elif cli_exit != 0 and resolved_result and Path(resolved_result).is_file():
                    detail = None
                    if "Model launcher error: active profile changed." in cli_stderr:
                        detail = "profile-changed"
                    elif "Model launcher error: quota thresholds changed." in cli_stderr:
                        detail = "thresholds-changed"
                    if detail is not None:
                        envelope_mod = modules["envelope"]
                        audit_mod = modules["audit"]
                        saved_envelope = envelope_mod.load_envelope(Path(resolved_result))
                        _build_builder_evidence(
                            audit_mod, envelope_mod, saved_envelope, None,
                            outcome="refused", return_code=2, detail=detail,
                        )
                        result["rejectedEnvelope"] = _envelope_allowlisted(saved_envelope)
                        result["builderDetail"] = detail
                        result["evidenceKind"] = "builder-level"
                        _summarize_env_hash(guard, envelope=saved_envelope)
            else:
                if cli_exit == 0:
                    try:
                        parsed = json.loads(cli_stdout)
                    except ValueError:
                        parsed = None
                    result["resolverResult"] = parsed
                    explicit = _cli_option(ARGS, ("-ThresholdsPath", "--thresholds"))
                    _summarize_env_hash(
                        guard, profile_path=invocation_profile,
                        thresholds_path=explicit, resolver_result=True,
                    )
                    if isinstance(parsed, dict):
                        candidates = parsed.get("candidates") or []
                        chosen = candidates[0] if candidates else None
                        result["resolved"] = {
                            key: chosen.get(key)
                            for key in ("provider", "agent", "model", "launchModel", "effort")
                        } if isinstance(chosen, dict) else None
            if not guard.extra and MODE in ("launcher", "resolver"):
                explicit_fallback = _cli_option(ARGS, ("--thresholds", "-ThresholdsPath"))
                _summarize_env_hash(
                    guard, profile_path=invocation_profile, thresholds_path=explicit_fallback,
                )
            guard.phase = "done"
            exit_status = cli_exit
        else:
            raise ValueError(f"unknown driver mode: {MODE}")
    except BaseException as exc:  # noqa: BLE001 - fixture reports type/short message
        if isinstance(exc, SystemExit):
            code = exc.code
            exit_status = code if isinstance(code, int) else 1
        else:
            exit_status = 1
            result["error"] = {
                "type": type(exc).__name__,
                "message": str(exc)[:300],
            }
    finally:
        receipt = {
            "schema": "orca-w2-guard-receipt/1",
            "mode": MODE,
            "phase": guard.phase,
            "defaultOpenAttempts": guard.defaultOpenAttempts,
            "outsideOpenAttempts": guard.outsideOpenAttempts,
            "processAttempts": guard.processAttempts,
            "socketAttempts": guard.socketAttempts,
            "sourceWriteAttempts": guard.sourceWriteAttempts,
            "botFilesRead": sorted(guard.botFilesRead),
        }
        receipt.update(guard.extra)
        try:
            CAPTURES_DIR.mkdir(parents=True, exist_ok=True)
            try:
                with open(RECEIPT_PATH, "w", encoding="utf-8") as handle:
                    json.dump(receipt, handle, ensure_ascii=True, sort_keys=True)
            except PermissionError:
                raise
        except Exception:
            pass
    print(json.dumps(result, ensure_ascii=True, separators=(",", ":")))
    sys.exit(exit_status)


if __name__ == "__main__":
    main()
