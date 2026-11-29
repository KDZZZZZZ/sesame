"""Isolated, host-supervised strategy step process. Checkpoints are supplied on every request."""
import ctypes
import errno
import json
import os
from pathlib import Path
import shutil
import sys
import time

ROOT = Path(sys.argv[1]).resolve()
MODULES = Path(__file__).resolve().parent
sys.path.insert(0, str(MODULES))


def shared_file(operation):
    """On Windows a just-renamed IPC file can retain the publisher's sharing lock."""
    deadline = time.monotonic() + 2
    delay = 0.005
    while True:
        try:
            return operation()
        except OSError as exc:
            transient = exc.errno in (errno.EACCES, errno.EBUSY, errno.EPERM) or getattr(exc, "winerror", None) in (5, 32, 33)
            if os.name != "nt" or not transient or time.monotonic() >= deadline:
                raise
            time.sleep(delay)
            delay = min(0.05, delay * 2)


def memory_limit(mib):
    limit = mib * 1024 * 1024
    if os.name != "nt":
        import resource
        resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
        return None
    from ctypes import wintypes as wt
    class Basic(ctypes.Structure):
        _fields_ = [("ProcessUserTime", ctypes.c_longlong), ("JobUserTime", ctypes.c_longlong),
                    ("LimitFlags", wt.DWORD), ("MinWS", ctypes.c_size_t), ("MaxWS", ctypes.c_size_t),
                    ("ActiveProcessLimit", wt.DWORD), ("Affinity", ctypes.c_size_t),
                    ("PriorityClass", wt.DWORD), ("SchedulingClass", wt.DWORD)]
    class Extended(ctypes.Structure):
        _fields_ = [("BasicLimitInformation", Basic), ("IoInfo", ctypes.c_ulonglong * 6),
                    ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wt.LPCWSTR]
    kernel.CreateJobObjectW.restype = wt.HANDLE
    kernel.GetCurrentProcess.restype = wt.HANDLE
    kernel.AssignProcessToJobObject.argtypes = [wt.HANDLE, wt.HANDLE]
    kernel.SetInformationJobObject.argtypes = [wt.HANDLE, ctypes.c_int, ctypes.c_void_p, wt.DWORD]
    job = kernel.CreateJobObjectW(None, None)
    limits = Extended()
    limits.BasicLimitInformation.LimitFlags = 0x100
    limits.ProcessMemoryLimit = limit
    if not job or not kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)) or not kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess()):
        raise ctypes.WinError(ctypes.get_last_error())
    return job


def publish(name, value):
    path = ROOT / (name + ".tmp")
    with path.open("x", encoding="utf-8") as handle:
        json.dump(value, handle, ensure_ascii=True, separators=(",", ":"), allow_nan=False)
    shared_file(lambda: path.replace(ROOT / name))


def main():
    boot = json.loads(shared_file(lambda: (ROOT / "boot.json").read_text(encoding="utf-8")))
    token = boot["token"]
    try:
        job = memory_limit(boot["memoryMiB"])
        from runner import main as advance
        publish("ready.json", {"ready": True, "token": token, "pid": os.getpid()})
    except Exception as exc:
        publish("ready.json", {"ready": False, "token": token, "pid": os.getpid(), "error": (type(exc).__name__ + ": " + str(exc))[:200]})
        return
    start = last = time.monotonic()
    path = ROOT / "request.json"
    stop = ROOT / ("stop-" + token)
    while (time.monotonic()-start)*1000 < boot["lifetimeMs"] and (time.monotonic()-last)*1000 < boot["idleMs"]:
        if stop.exists():
            return
        if not path.exists():
            time.sleep(0.003)
            continue
        try:
            if shared_file(path.stat).st_size > 32 * 1024 * 1024:
                return
            envelope = json.loads(shared_file(lambda: path.read_text(encoding="utf-8")))
            # Removing this envelope claims the step. The supervisor may resubmit
            # it only if this process exited before reaching that boundary.
            shared_file(path.unlink)
        except FileNotFoundError:
            continue
        identifier = envelope["id"]
        import uuid
        if envelope["token"] != token or str(uuid.UUID(identifier)) != identifier:
            return
        request = envelope["request"]
        if request.get("operation") != "step" or Path(request["program"]["workdir"]).resolve() != ROOT:
            return
        original_path = list(sys.path)
        try:
            response = advance(request)
        except Exception as exc:
            response = {"status":"failed", "error":{"message":str(exc)[:1000]}}
        finally:
            sys.path[:] = original_path
            directory = ROOT / "program"
            if directory.exists():
                if directory.is_symlink() or directory.resolve().parent != ROOT:
                    return
                shared_file(lambda: shutil.rmtree(directory) if directory.exists() else None)
        publish("out-" + identifier, {"id":identifier, "token":token, "response":response})
        last = time.monotonic()


if __name__ == "__main__":
    main()
