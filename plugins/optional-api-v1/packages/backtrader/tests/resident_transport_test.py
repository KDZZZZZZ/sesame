"""A real Win32 sharing violation must not terminate a resident strategy worker."""
import ctypes
import os
from pathlib import Path
import runpy
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch


MODULE = Path(__file__).resolve().parents[1] / "resident_step.py"
with patch.object(sys, "argv", [str(MODULE), str(MODULE.parent)]):
    shared_file = runpy.run_path(str(MODULE))["shared_file"]


class ResidentTransportTests(unittest.TestCase):
    def test_missing_file_is_not_retried(self):
        attempts = []

        def missing():
            attempts.append(None)
            raise FileNotFoundError()

        with self.assertRaises(FileNotFoundError):
            shared_file(missing)
        self.assertEqual(len(attempts), 1)

    @unittest.skipUnless(os.name == "nt", "requires Windows file-sharing semantics")
    def test_request_is_read_after_short_exclusive_writer_lock(self):
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                                      wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
        kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "request.json")
            path.write_text("published", encoding="utf-8")
            handle = kernel.CreateFileW(str(path), 0x80000000, 0, None, 3, 0, None)
            self.assertNotEqual(handle, wintypes.HANDLE(-1).value)
            release = threading.Timer(0.12, kernel.CloseHandle, args=[handle])
            try:
                with self.assertRaises(PermissionError):
                    path.read_text(encoding="utf-8")
                release.start()
                self.assertEqual(shared_file(lambda: path.read_text(encoding="utf-8")), "published")
            finally:
                if release.ident is not None:
                    release.join()
                else:
                    kernel.CloseHandle(handle)


if __name__ == "__main__":
    unittest.main()
