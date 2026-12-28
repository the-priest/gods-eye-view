#!/usr/bin/env python3
"""God's Eye View — desktop shell (Qt 6 / QtWebEngine).

The upstream app is a dev/preview server plus a browser page. This shell
turns it into an ordinary desktop program:

  * a real window (title, icon, maximise, its own identity in the taskbar),
  * a system-tray icon with Show / Hide / Quit and a live status line,
  * Close-to-tray so the feeds keep refreshing with the window hidden,
  * one process that owns both halves: the upstream preview server (the
    app's own code, on a local port) and `desktop/runner.mjs` (the headless
    feed runner) — both are stopped when the app quits.

Everything is resolved relative to this file, so it runs from the git
checkout or from an installed copy at ~/.local/share/gods-eye-view-desktop.

Usage
-----
    python3 shell.py                # normal desktop start
    python3 shell.py --no-tray      # window only (session without a tray)
    python3 shell.py --port 4191    # pin the local app port
    python3 shell.py --print-url    # start and print the URL, no window

Environment
-----------
    GEV_PREVIEW_PORT   local port (default 4173)
    GEV_NO_BUILD       set to 1 to skip `npm run build` when dist is stale
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

APP_ID = "com.thepriest.gods-eye-view"
APP_NAME = "God's Eye View"
DEFAULT_PORT = 4173

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
RUNNER = HERE / "runner.mjs"
INDEX_HTML = ROOT / "dist" / "index.html"


# --------------------------------------------------------------------------
# Qt imports (kept late so the process helpers can be imported without Qt)
# --------------------------------------------------------------------------


def _qt():
    try:
        from PyQt6 import QtCore, QtGui, QtWidgets  # noqa: F401
    except Exception as exc:  # pragma: no cover - environment problem
        sys.stderr.write(
            "God's Eye View desktop needs PyQt6 with QtWebEngine.\n"
            "  sudo pacman -S python-pyqt6 python-pyqt6-webengine\n"
            f"({exc})\n"
        )
        raise SystemExit(2)
    try:
        from PyQt6 import QtWebEngineWidgets  # noqa: F401
    except Exception as exc:  # pragma: no cover
        sys.stderr.write(
            "God's Eye View desktop needs the QtWebEngine Python bindings:\n"
            "  sudo pacman -S python-pyqt6-webengine\n"
            f"({exc})\n"
        )
        raise SystemExit(2)
    return QtCore, QtGui, QtWidgets


# --------------------------------------------------------------------------
# Port + child processes
# --------------------------------------------------------------------------


def port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        try:
            s.connect(("127.0.0.1", port))
            return True
        except OSError:
            return False


def pick_port(preferred: int) -> int:
    for port in range(preferred, preferred + 20):
        if not port_in_use(port):
            return port
    raise SystemExit(f"No free local port near {preferred}")


def dist_is_stale() -> bool:
    """True when `dist` is missing or older than the project's sources."""
    if not INDEX_HTML.exists():
        return True
    index_mtime = INDEX_HTML.stat().st_mtime
    for folder in ("src", "public", "build"):
        base = ROOT / folder
        if not base.exists():
            continue
        for path in base.rglob("*"):
            if path.is_file() and path.stat().st_mtime > index_mtime:
                return True
    pkg = ROOT / "package.json"
    return pkg.exists() and pkg.stat().st_mtime > index_mtime


def ensure_build(log_file: Path) -> None:
    if os.environ.get("GEV_NO_BUILD") == "1" or not dist_is_stale():
        return
    with log_file.open("ab") as out:
        proc = subprocess.run(
            ["npm", "run", "build"],
            cwd=ROOT,
            stdout=out,
            stderr=subprocess.STDOUT,
            check=False,
        )
    if proc.returncode != 0:
        sys.stderr.write(f"npm run build failed — see {log_file}\n")


def _die_with_parent() -> None:
    """Linux: deliver SIGTERM to the child when its parent dies (even on
    SIGKILL), so a crashed shell never leaves a server or runner behind."""
    try:
        PR_SET_PDEATHSIG = 1
        ctypes.CDLL("libc.so.6").prctl(PR_SET_PDEATHSIG, signal.SIGTERM)
    except Exception:
        pass


class Backend:
    """The two child processes: the app server and the feed runner."""

    def __init__(self, root: Path, port: int, log_dir: Path) -> None:
        self.root = root
        self.port = port
        self.log_dir = log_dir
        self.origin = f"http://127.0.0.1:{port}"
        self.preview: subprocess.Popen | None = None
        self.runner_proc: subprocess.Popen | None = None

    # -- app server ------------------------------------------------------

    def start_preview(self) -> None:
        vite = self.root / "node_modules" / ".bin" / "vite"
        cmd = [
            str(vite),
            "preview",
            "--port",
            str(self.port),
            "--host",
            "127.0.0.1",
            "--strictPort",
        ]
        self.preview = subprocess.Popen(
            cmd,
            cwd=self.root,
            stdout=open(self.log_dir / "preview.log", "ab"),
            stderr=subprocess.STDOUT,
            preexec_fn=_die_with_parent,
        )

    def wait_preview(self, timeout: float = 90.0) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.preview and self.preview.poll() is not None:
                return False
            try:
                with urllib.request.urlopen(self.origin + "/", timeout=2) as r:
                    if r.status == 200:
                        return True
            except Exception:
                time.sleep(0.4)
        return False

    # -- feed runner -----------------------------------------------------

    def start_runner(self) -> None:
        node = os.environ.get("GEV_NODE", "node")
        self.runner_proc = subprocess.Popen(
            [node, str(RUNNER), f"--origin={self.origin}"],
            cwd=self.root,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=open(self.log_dir / "runner.log", "ab"),
            text=True,
            bufsize=1,
            preexec_fn=_die_with_parent,
        )

    def runner_lines(self):
        """Yield decoded JSON lines from the runner until it exits."""
        proc = self.runner_proc
        if not proc or not proc.stdout:
            return
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                yield json.loads(line)
            except json.JSONDecodeError:
                continue

    def stop(self) -> None:
        for proc in (self.runner_proc, self.preview):
            if proc and proc.poll() is None:
                try:
                    proc.terminate()
                    proc.wait(timeout=5)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass


# --------------------------------------------------------------------------
# Icon + window
# --------------------------------------------------------------------------


def make_icon():
    from PyQt6 import QtGui

    for base in (HERE / "icons", ROOT / "desktop" / "icons"):
        for size in (256, 128, 64, 512):
            path = base / f"gods-eye-view-{size}.png"
            if path.exists():
                return QtGui.QIcon(str(path))
    fallback = ROOT / "public" / "icons" / "icon-512.png"
    if fallback.exists():
        return QtGui.QIcon(str(fallback))
    return QtGui.QIcon()


class ShellWindow:
    """Creates and wires the main window. Kept as a class so it can be
    driven from a test harness without launching anything by itself."""

    tray = None
    tray_available = False
    status_action = None

    def __init__(self, app, backend: Backend) -> None:
        QtCore, QtGui, QtWidgets = _qt()
        self.QtCore = QtCore
        self.QtWidgets = QtWidgets
        self.app = app
        self.backend = backend
        self.force_quit = False
        self.status_by_layer: dict[str, str] = {}

        from PyQt6 import QtWebEngineWidgets
        from PyQt6.QtWebEngineCore import QWebEngineSettings

        self.window = QtWidgets.QMainWindow()
        self.window.setWindowTitle(f"{APP_NAME} — Recon")
        self.window.setWindowIcon(make_icon())
        self.window.resize(1500, 950)

        self.view = QtWebEngineWidgets.QWebEngineView(self.window)
        settings = self.view.settings()
        settings.setAttribute(
            QWebEngineSettings.WebAttribute.LocalStorageEnabled, True
        )
        settings.setAttribute(QWebEngineSettings.WebAttribute.WebGLEnabled, True)
        settings.setAttribute(
            QWebEngineSettings.WebAttribute.JavascriptCanAccessClipboard, True
        )
        settings.setAttribute(
            QWebEngineSettings.WebAttribute.JavascriptCanOpenWindows, False
        )
        self.window.setCentralWidget(self.view)

        self.window.closeEvent = self._on_close  # type: ignore[method-assign]
        self.window.showMaximized()

    # -- lifecycle -------------------------------------------------------

    def load(self) -> None:
        self.view.load(self.QtCore.QUrl(self.backend.origin + "/"))

    def _on_close(self, event) -> None:
        if self.force_quit or not self.tray_available:
            event.accept()
            self.quit()
            return
        event.ignore()
        self.window.hide()
        self._notify_once()

    def _notify_once(self) -> None:
        if getattr(self, "_notified", False):
            return
        self._notified = True
        try:
            self.tray.showMessage(
                APP_NAME,
                "Still watching in the background. Click the eye in the "
                "tray to reopen, or Quit from its menu.",
            )
        except Exception:
            pass

    def quit(self) -> None:
        self.force_quit = True
        try:
            if self.tray is not None:
                self.tray.hide()
        except Exception:
            pass
        self.backend.stop()
        self.app.quit()

    # -- tray ------------------------------------------------------------

    def setup_tray(self) -> None:
        QtCore, _, QtWidgets = self.QtCore, None, self.QtWidgets
        if not QtWidgets.QSystemTrayIcon.isSystemTrayAvailable():
            self.tray = None
            return
        tray = QtWidgets.QSystemTrayIcon(make_icon(), self.window)
        tray.setToolTip(f"{APP_NAME} — live feeds")
        menu = QtWidgets.QMenu(self.window)
        act_show = menu.addAction("Show window")
        act_show.triggered.connect(self.show_window)
        self.status_action = menu.addAction("Feeds: starting…")
        self.status_action.setEnabled(False)
        menu.addSeparator()
        act_quit = menu.addAction("Quit God's Eye View")
        act_quit.triggered.connect(self.quit)
        tray.setContextMenu(menu)
        tray.activated.connect(self._tray_activated)
        tray.show()
        self.tray = tray
        self.tray_available = True

    def _tray_activated(self, reason) -> None:
        if reason == self.tray.activationReason().Trigger:
            if self.window.isVisible():
                self.window.hide()
            else:
                self.show_window()

    def show_window(self) -> None:
        self.window.show()
        if self.window.isMinimized():
            self.window.showNormal()
        self.window.raise_()
        self.window.activateWindow()

    # -- feed status -----------------------------------------------------

    def apply_runner_event(self, event: dict) -> None:
        """A runner JSON line → tray status text."""
        if event.get("event") != "layer":
            return
        layer = event.get("layer", "?")
        state = event.get("state", "?")
        count = event.get("count")
        label = {
            "live": f"{count} live" if isinstance(count, int) else "live",
            "loading": "loading…",
            "off": "off",
            "error": "error",
        }.get(state, state)
        self.status_by_layer[layer] = label
        self._refresh_tray_status()

    def _refresh_tray_status(self) -> None:
        tray = getattr(self, "tray", None)
        if tray is None or self.status_action is None:
            return
        live = [
            f"{layer}: {label}"
            for layer, label in self.status_by_layer.items()
            if label != "off"
        ]
        text = " · ".join(live) if live else "Feeds: starting…"
        if len(text) > 70:
            text = text[:67] + "…"
        self.status_action.setText(text)
        tray.setToolTip(f"{APP_NAME}\n{text}")


# --------------------------------------------------------------------------
# Entry point
# --------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=f"{APP_NAME} desktop shell")
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("GEV_PREVIEW_PORT", DEFAULT_PORT)),
    )
    parser.add_argument("--no-tray", action="store_true")
    parser.add_argument("--print-url", action="store_true")
    args = parser.parse_args(argv)

    log_dir = Path(
        os.environ.get("XDG_STATE_HOME", str(Path.home() / ".local" / "state"))
    ) / "gods-eye-view"
    log_dir.mkdir(parents=True, exist_ok=True)

    ensure_build(log_dir / "build.log")
    port = pick_port(args.port)
    backend = Backend(ROOT, port, log_dir)
    backend.start_preview()
    if args.print_url:
        ok = backend.wait_preview()
        print(f"{backend.origin}/ {'ok' if ok else 'FAILED'}")
        backend.stop()
        return 0 if ok else 1
    if not backend.wait_preview():
        sys.stderr.write(
            f"God's Eye View server did not start — see {log_dir}/preview.log\n"
        )
        backend.stop()
        return 1

    QtCore, QtGui, QtWidgets = _qt()
    QtCore.QCoreApplication.setApplicationName("gods-eye-view")
    QtCore.QCoreApplication.setOrganizationName("the-priest")
    app = QtWidgets.QApplication(sys.argv[:1])
    app.setDesktopFileName(APP_ID)

    window = ShellWindow(app, backend)
    window.setup_tray()

    app.aboutToQuit.connect(backend.stop)

    def _on_signal(*_a) -> None:
        window.quit()

    signal.signal(signal.SIGINT, _on_signal)
    signal.signal(signal.SIGTERM, _on_signal)

    tick = QtCore.QTimer()
    tick.timeout.connect(lambda: None)
    tick.start(500)

    if args.no_tray:
        window.tray = None
        window.tray_available = False
    window.load()
    window.show_window()

    backend.start_runner()

    def watch_runner() -> None:
        for event in backend.runner_lines():
            if event.get("event") == "layer":
                window.apply_runner_event(event)

    threading.Thread(target=watch_runner, daemon=True).start()

    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())
