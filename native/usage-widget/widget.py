#!/usr/bin/env python3
"""Native Linux usage mini ball. Displays account allowances from the installed Codex Status service."""
import json
import ctypes
import ctypes.util
import os
import re
import pathlib
import sys
import time
import hashlib
import subprocess
from datetime import datetime

from PyQt6.QtCore import Qt, QObject, QTimer, QUrl, QPoint, QRect, QRectF, pyqtSignal, pyqtSlot
from PyQt6.QtGui import QColor, QDesktopServices, QPainter, QPen, QFont
from concurrent.futures import ThreadPoolExecutor
from status_client import StatusClient
from PyQt6.QtWidgets import QApplication, QWidget, QVBoxLayout, QHBoxLayout, QLabel, QPushButton, QScrollArea, QProgressBar, QFrame, QMenu

DATA = pathlib.Path.home() / ".local/share/codex-status"
BALL = 54
HOVER_DELAY_MS = 120
COLLAPSE_DELAY_MS = 450
ROTATION_INTERVAL_MS = 3000
SCREEN_SETTLE_MS = 350


def duration(minutes):
    if not isinstance(minutes, (int, float)) or minutes <= 0:
        return "Unknown window"
    for unit, size in (("week", 10080), ("day", 1440), ("hour", 60)):
        if minutes % size == 0:
            count = int(minutes / size)
            return f"{count} {unit}{'s' if count != 1 else ''}"
    return f"{minutes:g} min"


def countdown(reset, now):
    if not isinstance(reset, (int, float)):
        return "Reset time unavailable"
    left = int(reset - now)
    if left <= 0:
        return "Reset passed · awaiting confirmation"
    days, rem = divmod(left, 86400)
    hours, rem = divmod(rem, 3600)
    minutes, seconds = divmod(rem, 60)
    return f"Resets in {days}d {hours}h" if days else f"Resets in {hours}h {minutes}m" if hours else f"Resets in {minutes}m {seconds}s"


RESET_ACTIVITY = {
    "received": "New reset chance received.", "reset": "Reset used.",
    "alreadyRedeemed": "Reset use confirmed.", "nothingToReset": "No eligible usage to reset yet.",
    "noCredit": "This reset is no longer available.", "failed": "Reset attempt failed. Check again before retrying.",
    "unavailable": "Reset availability changed. Check again.",
}


def reset_credit_lines(account, data, online, now):
    summary = account.get("resetCredits")
    if summary is None:
        return "Reset chances: unknown · Codex has not supplied details"
    lines = [f"Reset chances: {summary.get('availableCount', '—')}"]
    if not online or account.get("stale"):
        lines.append("Last known count · waiting for a fresh reading")
    elif account.get("resetAutomationError"):
        lines.append("Auto-use blocked · cannot save or read local retry history")
    elif account.get("source") == "machine":
        lines.append("Manage resets in Codex on this PC")
    elif data.get("demo"):
        lines.append("Demo only · no resets will be used")
    elif data.get("paused"):
        lines.append("Auto-use paused with polling")
    elif data.get("autoUseResetCredits"):
        lines.append("Auto-use 5 minutes before expiry")
    else:
        lines.append("Auto-use off · use expiring resets in Codex")
    credits = summary.get("credits") or []
    if summary.get("availableCount", 0) > len(credits):
        lines.append("Some expiry details unavailable · cannot schedule those resets")
    for credit in credits:
        expiry = credit.get("expiresAt")
        if not credit.get("expiryKnown"):
            timing = "Expiry unavailable"
        elif expiry is None:
            timing = "Does not expire"
        elif expiry <= now:
            timing = "Expired · awaiting updated count"
        else:
            timing = countdown(expiry, now).replace("Resets in", "Expires in")
        lines.append(f"{credit.get('title') or 'Rate-limit reset'} · {timing}")
    activity = account.get("resetActivity") or {}
    if activity.get("kind") in RESET_ACTIVITY:
        lines.append(RESET_ACTIVITY[activity["kind"]])
    return "\n".join(lines)


def reset_notifications(snapshot, now):
    if snapshot.get("demo"):
        return []
    events = []
    for account in snapshot.get("accounts", []):
        if account.get("stale"):
            continue
        activity = account.get("resetActivity") or {}
        kind = activity.get("kind")
        if kind in RESET_ACTIVITY and now - activity.get("at", 0) < 86400:
            # Repeated retry failures/no-ops share a daily notification, avoiding
            # a desktop alert every thirty seconds while the backend recovers.
            stamp = int(activity.get("at", 0) // 86400) if kind in ("failed", "nothingToReset", "unavailable") else activity.get("at")
            events.append((f"{account.get('id')}/{kind}/{stamp}", account.get("alias", "Account"), RESET_ACTIVITY[kind]))
        for credit in (account.get("resetCredits") or {}).get("credits") or []:
            expiry = credit.get("expiresAt")
            if credit.get("status") != "available" or not isinstance(expiry, (int, float)) or not 0 < expiry - now <= 3600:
                continue
            stage = "5m" if expiry - now <= 300 else "1h"
            text = "Reset chance expires within five minutes." if stage == "5m" else "Reset chance expires within one hour."
            text += " Auto-use is enabled." if snapshot.get("autoUseResetCredits") and not snapshot.get("paused") else " Auto-use is paused or off."
            events.append((f"{account.get('id')}/{credit.get('id')}/{expiry}/{stage}", account.get("alias", "Account"), text))
    return events


def bound(point, size, area):
    return QPoint(max(area.left(), min(point.x(), area.right() - size[0] + 1)), max(area.top(), min(point.y(), area.bottom() - size[1] + 1)))


def screen_area(screen):
    # XWayland can advertise _NET_WORKAREA in compositor logical pixels while
    # RandR uses scaled native pixels. Qt may cache their clipped intersection
    # after a layout change. Use per-screen geometry in the same units as move().
    # Qt also documents full geometry as the fallback on multi-monitor X11.
    if QApplication.platformName() == "xcb" and (os.environ.get("XDG_SESSION_TYPE") == "wayland"
            or os.environ.get("WAYLAND_DISPLAY") or len(QApplication.screens()) > 1):
        return screen.geometry()
    area = screen.availableGeometry()
    return area if not area.isEmpty() else screen.geometry()


class ScreenBoundsWatcher(QObject):
    """Sleep in Qt's event loop until a display, resume, or unlock notification."""
    changed = pyqtSignal()

    def __init__(self, parent=None, watch_wake=True):
        super().__init__(parent)
        self.timer = QTimer(self)
        self.timer.setSingleShot(True)
        self.timer.setInterval(SCREEN_SETTLE_MS)
        self.timer.timeout.connect(self.changed.emit)
        self.screens = []
        app = QApplication.instance()
        app.screenAdded.connect(self.screen_added)
        app.screenRemoved.connect(self.screen_removed)
        app.primaryScreenChanged.connect(self.schedule)
        for screen in app.screens():
            self.watch_screen(screen)
        self.wake_connections = self.connect_wake_signals() if watch_wake else []

    def watch_screen(self, screen):
        if screen in self.screens:
            return
        self.screens.append(screen)
        screen.geometryChanged.connect(self.schedule)
        screen.availableGeometryChanged.connect(self.schedule)
        screen.logicalDotsPerInchChanged.connect(self.schedule)
        screen.physicalDotsPerInchChanged.connect(self.schedule)

    def screen_added(self, screen):
        self.watch_screen(screen)
        self.schedule()

    def screen_removed(self, screen):
        if screen in self.screens:
            self.screens.remove(screen)
        # Qt disconnects signals when the removed QScreen is destroyed.
        self.schedule()

    def schedule(self, *_args):
        self.timer.start()

    @pyqtSlot(bool)
    def sleep_changed(self, sleeping):
        if not sleeping:
            self.schedule()

    @pyqtSlot(bool)
    def lock_changed(self, locked):
        if not locked:
            self.schedule()

    def connect_wake_signals(self):
        # QtDBus is optional on other Linux installs; screen events still work.
        try:
            from PyQt6.QtDBus import QDBusConnection
        except ImportError:
            return []
        return [
            QDBusConnection.systemBus().connect("org.freedesktop.login1", "/org/freedesktop/login1",
                "org.freedesktop.login1.Manager", "PrepareForSleep", self.sleep_changed),
            QDBusConnection.sessionBus().connect("org.freedesktop.ScreenSaver", "/ScreenSaver",
                "org.freedesktop.ScreenSaver", "ActiveChanged", self.lock_changed),
        ]


def popup_bounds(ball, area, desired_height=680):
    gap = 8
    left_space = max(0, ball.left() - area.left() - gap)
    right_space = max(0, area.right() - ball.right() - gap)
    left = left_space >= 410 or left_space >= right_space
    width = max(1, min(410, left_space if left else right_space))
    vertical_margin = min(8, max(0, (area.height() - 1) // 2))
    height = max(1, min(desired_height, area.height() - 2 * vertical_margin))
    x = ball.left() - gap - width if left else ball.right() + gap + 1
    y = max(area.top() + vertical_margin, min(ball.top(), area.bottom() - vertical_margin - height + 1))
    return QRect(x, y, width, height)


def account_indicators(snapshot, online):
    indicators = []
    for account in sorted((snapshot or {}).get("accounts", []), key=lambda a: a.get("alias", "")):
        values = [w["remainingPercent"] for b in account.get("buckets", []) for w in b.get("windows", []) if isinstance(w.get("remainingPercent"), (int, float))]
        remaining = max(0, min(100, min(values))) if values else None
        status, color = "available", "#9edbbf"
        if not online:
            status, color, remaining = "disconnected", "#677873", None
        elif account.get("status") in ("login_required", "unsupported_auth"):
            status, color, remaining = "login required", "#d6a8cc", None
        elif account.get("stale"):
            status, color, remaining = "stale", "#d8b786", None
        elif remaining is None:
            status, color = "unknown", "#8c9b98"
        elif remaining <= (snapshot or {}).get("lowAllowancePercent", 20):
            status, color = "low allowance", "#e3b679"
        indicators.append({"alias": account.get("alias", "Account"), "remaining": remaining, "color": color, "status": status})
    return indicators


def short_duration(minutes):
    if not isinstance(minutes, (int, float)) or minutes <= 0:
        return "?"
    for suffix, unit in (("w", 10080), ("d", 1440), ("h", 60)):
        if minutes % unit == 0:
            return f"{int(minutes / unit)}{suffix}"
    return f"{minutes:g}m"


def quota_buckets(account):
    # The app-server map order can change between reads. Keep the regular Codex
    # pool first and other pools stable so rotation does not jump after a poll.
    return sorted(account.get("buckets", []), key=lambda b: (b.get("id") != "codex" and (b.get("name") or "").casefold() != "codex", (b.get("name") or b.get("id") or "").casefold(), b.get("id", "")))


def bucket_labels(account):
    buckets = quota_buckets(account)
    labels = []
    for index, bucket in enumerate(buckets, 1):
        name = bucket.get("name") or bucket.get("id") or f"Pool{index}"
        words = [word for word in re.split(r"[\s_-]+", name) if word]
        short = (words[-1] if words else f"Pool{index}")[:5].capitalize()
        labels.append(short)
    # Keep distinct pools distinguishable even when their shortened names match.
    return [f"B{index}" if labels.count(label) > 1 else label for index, label in enumerate(labels, 1)]


def ball_frames(snapshot, online):
    data = snapshot or {}
    accounts = sorted(data.get("accounts", []), key=lambda a: a.get("alias", ""))
    frames = [{"key": "accounts", "title": "ALL", "value": str(len(accounts)), "caption": "ACCOUNTS", "color": "#dce8e2", "remaining": None, "description": f"{len(accounts)} monitored accounts"}]
    for index, account in enumerate(accounts, 1):
        alias = account.get("alias", "Account")
        account_id = account.get("id", str(index))
        buckets = quota_buckets(account)
        labels = bucket_labels(account)
        multiple_buckets = len(buckets) > 1
        windows = [(bucket, window, labels[bucket_index]) for bucket_index, bucket in enumerate(buckets) for window in bucket.get("windows", [])]
        if not windows:
            windows = [({}, {}, "")]
        for bucket, window, bucket_label in windows:
            remaining = window.get("remainingPercent")
            if not isinstance(remaining, (int, float)):
                remaining = None
            else:
                remaining = max(0, min(100, remaining))
            value = f"{remaining:.0f}%" if remaining is not None else "—"
            caption, color = "LEFT", "#9edbbf"
            if not online:
                caption, color = "OFFLINE", "#8c9b98"
            elif account.get("status") in ("login_required", "unsupported_auth"):
                value, caption, color, remaining = "!", "LOGIN", "#d6a8cc", None
            elif account.get("stale"):
                caption, color = "STALE", "#d8b786"
            elif remaining is None:
                caption, color = "UNKNOWN", "#8c9b98"
            elif remaining <= data.get("lowAllowancePercent", 20):
                color = "#e3b679"
            title = f"A{index} · {short_duration(window.get('windowDurationMins'))}" if window else f"A{index}"
            if multiple_buckets and window:
                title = f"A{index} {bucket_label}"
                caption = f"{short_duration(window.get('windowDurationMins'))} {caption}"
            frames.append({"key": f"{account_id}/{bucket.get('id', '')}/{window.get('id', '')}", "title": title, "value": value,
                "caption": caption, "color": color, "remaining": remaining,
                "description": f"Account {index}, {alias}, {bucket.get('name') or bucket.get('id', '')}, {duration(window.get('windowDurationMins'))}: {value} {caption.lower()}"})
        credits = account.get("resetCredits")
        if credits is not None:
            frames.append({"key": f"{account_id}/reset-credits", "title": f"A{index}", "value": str(credits.get("availableCount", "—")),
                "caption": "OFFLINE" if not online else "STALE" if account.get("stale") else "RESETS", "color": "#e3b679", "remaining": None,
                "description": f"{alias}: {credits.get('availableCount', 'unknown')} reset chances"})
    return frames


class NativePointer:
    """Read window-relative XWayland pixels; Qt global coordinates can be stale."""
    def __init__(self):
        self.display = None
        if QApplication.platformName() != "xcb":
            return
        try:
            self.lib = ctypes.CDLL(ctypes.util.find_library("X11") or "libX11.so.6")
            self.lib.XOpenDisplay.argtypes = [ctypes.c_char_p]
            self.lib.XOpenDisplay.restype = ctypes.c_void_p
            self.lib.XCloseDisplay.argtypes = [ctypes.c_void_p]
            ulong = ctypes.POINTER(ctypes.c_ulong)
            integer = ctypes.POINTER(ctypes.c_int)
            uint = ctypes.POINTER(ctypes.c_uint)
            self.lib.XQueryPointer.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ulong, ulong, integer, integer, integer, integer, uint]
            self.lib.XQueryPointer.restype = ctypes.c_int
            self.lib.XGetGeometry.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ulong, integer, integer, uint, uint, uint, uint]
            self.lib.XGetGeometry.restype = ctypes.c_int
            self.display = self.lib.XOpenDisplay(None)
        except (OSError, AttributeError):
            self.display = None

    def sample(self, window):
        if not self.display:
            return None
        root, child = ctypes.c_ulong(), ctypes.c_ulong()
        rx, ry, x, y = (ctypes.c_int() for _ in range(4))
        mask = ctypes.c_uint()
        ref = ctypes.byref
        if not self.lib.XQueryPointer(self.display, int(window), ref(root), ref(child), ref(rx), ref(ry), ref(x), ref(y), ref(mask)):
            return None
        gx, gy = ctypes.c_int(), ctypes.c_int()
        width, height, border, depth = (ctypes.c_uint() for _ in range(4))
        if not self.lib.XGetGeometry(self.display, int(window), ref(root), ref(gx), ref(gy), ref(width), ref(height), ref(border), ref(depth)):
            return None
        return 0 <= x.value < width.value and 0 <= y.value < height.value, bool(mask.value & 256)

    def close(self):
        if self.display:
            self.lib.XCloseDisplay(self.display)
            self.display = None


class MonitorPanel(QFrame):
    def __init__(self, owner):
        # A hover preview belongs to the ball and must never request activation.
        # KWin can mark even a non-focusable Tool window as demanding attention
        # when mapping it. ToolTip gives this interactive preview popup semantics
        # instead of application activation/task-manager semantics.
        super().__init__(owner, Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint
                         | Qt.WindowType.ToolTip | Qt.WindowType.WindowDoesNotAcceptFocus)
        self.owner = owner
        self.setWindowTitle("Codex Status Monitor")
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)

    def paintEvent(self, _event):
        # The native window is translucent only for its rounded corners. Qt's
        # stylesheet background is not reliably painted on this tooltip window.
        # Paint an opaque surface so desktop colors cannot wash out the text.
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        painter.setPen(QPen(QColor("#3b4c42"), 1))
        painter.setBrush(QColor("#161d19"))
        painter.drawRoundedRect(QRectF(self.rect()).adjusted(.5, .5, -.5, -.5), 13, 13)

    def enterEvent(self, event):
        self.owner.panel_leave_latched = False
        self.owner.panel_entered()
        super().enterEvent(event)

    def leaveEvent(self, event):
        self.owner.panel_leave_latched = True
        self.owner.panel_left()
        super().leaveEvent(event)

    def closeEvent(self, event):
        self.owner.collapse()
        event.ignore()


class UsageBall(QWidget):
    response = pyqtSignal(object, int, object)
    def __init__(self, test=False, state_dir=None):
        super().__init__()
        self.test = test
        self.expanded = False
        self.pinned = False
        self.dragging = False
        self.drag_last_event = 0
        self.pointer_down = False
        self.menu_open = False
        self.pointer_inside = False
        self.panel_inside = False
        self.panel_leave_latched = False
        self.native_leave_latched = False
        self.suppressed = False
        self.snapshot = None
        self.online = False
        self.ready_recorded = False
        self.inflight = False
        self.manual_at = 0
        self.counters = []
        self.refresh_labels = []
        self.reset_labels = []
        self.reset_buttons = []
        self.reset_pending = set()
        self.notified_resets = set()
        self.offset = 0
        self.rotation_index = 0
        self.state_dir = pathlib.Path(state_dir) if state_dir is not None else DATA / "usage-widget"
        try:
            saved = json.loads((self.state_dir / "reset-notifications.json").read_text())
            self.notified_resets = {key for key in saved if isinstance(key, str) and re.fullmatch(r"[0-9a-f]{64}", key)} if isinstance(saved, list) else set()
        except (OSError, ValueError, TypeError):
            pass
        self.setWindowTitle("Codex Status Mini Ball")
        self.setWindowFlags(Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint | Qt.WindowType.Tool)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.setMouseTracking(True)
        self.setFixedSize(BALL, BALL)
        self.setAccessibleName("Codex usage: hover to expand, drag to move")
        self.client = StatusClient()
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.response.connect(lambda callback, code, result: callback(code, result))

        area = screen_area(QApplication.primaryScreen())
        self.anchor = QPoint(area.right() - 74, area.top() + area.height() // 3)
        if not test or state_dir is not None:
            try:
                saved = json.loads((self.state_dir / "position.json").read_text())
                self.anchor = QPoint(int(saved["x"]), int(saved["y"]))
            except (OSError, ValueError, KeyError):
                pass
        screen = QApplication.screenAt(self.anchor) or QApplication.primaryScreen()
        self.anchor = bound(self.anchor, (BALL, BALL), screen_area(screen))
        self.move(self.anchor)
        self.build_panel()

        self.enter_timer = QTimer(self)
        self.enter_timer.setSingleShot(True)
        self.enter_timer.timeout.connect(self.expand_if_hovered)
        self.leave_timer = QTimer(self)
        self.leave_timer.setSingleShot(True)
        self.leave_timer.timeout.connect(self.collapse_if_outside)
        self.pointer_probe = NativePointer() if not test else None
        self.pointer_timer = QTimer(self)
        self.pointer_timer.timeout.connect(self.poll_pointer)
        if self.pointer_probe and self.pointer_probe.display:
            self.pointer_timer.start(50)
            QApplication.instance().aboutToQuit.connect(self.pointer_probe.close)
        self.clock_timer = QTimer(self)
        self.clock_timer.timeout.connect(self.tick)
        self.clock_timer.start(1000)
        self.rotation_timer = QTimer(self)
        self.rotation_timer.timeout.connect(self.rotate_frame)
        if not test:
            self.rotation_timer.start(ROTATION_INTERVAL_MS)
        self.poll_timer = QTimer(self)
        self.poll_timer.timeout.connect(self.refresh_state)
        if not test:
            self.poll_timer.start(5000)
            QTimer.singleShot(0, self.refresh_state)
        self.bounds_pending = False
        self.bounds_watcher = ScreenBoundsWatcher(self, watch_wake=not test)
        self.bounds_watcher.changed.connect(self.refresh_screen_bounds)

    def refresh_screen_bounds(self):
        # Do not move the grabbed point under an active drag. Apply the latest
        # geometry on release, without a timer repeatedly retrying the refresh.
        if self.pointer_down:
            self.bounds_pending = True
            return
        self.bounds_pending = False
        screens = [screen for screen in QApplication.screens() if not screen.geometry().isEmpty()]
        if not screens:
            return
        # A disconnected monitor or a changed origin can leave the old anchor
        # in a gap. Keep it on the nearest remaining screen.
        screen = min(screens, key=lambda s: (bound(self.anchor, (BALL, BALL), screen_area(s)) - self.anchor).manhattanLength())
        position = bound(self.anchor, (BALL, BALL), screen_area(screen))
        moved = position != self.anchor
        self.anchor = position
        self.move(position)
        self.fit_popup()
        if moved:
            self.save_position()

    def build_panel(self):
        self.body = MonitorPanel(self)
        self.body.setObjectName("panel")
        self.body.setStyleSheet("""
        QLabel { color:#dce8e0; font:12px 'Sans Serif'; background:transparent; }
        QPushButton { color:#b9e8c7; background:#263d2d; border:1px solid #3d5b45; border-radius:5px; padding:6px 9px; font-size:11px; }
        QPushButton:hover { background:#36553f; } QPushButton:disabled { color:#81968a; }
        QScrollArea { border:0; background:transparent; } QScrollArea > QWidget > QWidget { background:transparent; }
        QFrame#account { background:#202823; border:1px solid #35473b; border-radius:8px; }
        QProgressBar { border:0; background:#37423b; border-radius:3px; min-height:5px; max-height:5px; }
        QProgressBar::chunk { background:#95dbae; border-radius:3px; }
        """)
        root = QVBoxLayout(self.body)
        root.setContentsMargins(16, 14, 16, 12)
        header = QHBoxLayout()
        title = QLabel("Codex Status")
        title.setStyleSheet("font-size:16px; font-weight:600;")
        header.addWidget(title, 1)
        pin = self.pin_button = QPushButton("Pin")
        pin.setCheckable(True)
        pin.toggled.connect(self.set_pinned)
        header.addWidget(pin)
        close = QPushButton("−")
        close.setToolTip("Collapse to mini ball")
        close.clicked.connect(self.collapse)
        header.addWidget(close)
        root.addLayout(header)
        self.connection = QLabel("Connecting to local collector…")
        self.connection.setWordWrap(True)
        self.connection.setStyleSheet("color:#91a99a; font-size:11px;")
        root.addWidget(self.connection)
        actions = QHBoxLayout()
        self.refresh_button = QPushButton("Refresh usage")
        self.refresh_button.clicked.connect(self.manual_refresh)
        actions.addWidget(self.refresh_button)
        settings = QPushButton("Account usage ↗")
        settings.clicked.connect(lambda: QDesktopServices.openUrl(QUrl(self.client.base + "/#usage")))
        actions.addWidget(settings)
        root.addLayout(actions)
        self.scroll = QScrollArea()
        self.scroll.setWidgetResizable(True)
        root.addWidget(self.scroll, 1)
        self.zone = QLabel()
        self.zone.setStyleSheet("font-size:10px; color:#8fa498;")
        root.addWidget(self.zone)
        self.body.hide()

    def set_pinned(self, value):
        self.pinned = value
        self.pin_button.blockSignals(True)
        self.pin_button.setChecked(value)
        self.pin_button.setText("Pinned" if value else "Pin")
        self.pin_button.blockSignals(False)
        if value:
            self.leave_timer.stop()
            self.expand()
        elif not self.over_either() and self.expanded:
            self.leave_timer.start(COLLAPSE_DELAY_MS)

    def over_either(self):
        return self.pointer_inside or (self.expanded and self.panel_inside)

    def expand(self):
        if self.expanded:
            return
        self.expanded = True
        self.panel_inside = False
        self.panel_leave_latched = False
        self.enter_timer.stop()
        self.leave_timer.stop()
        self.fit_popup()
        self.body.show()
        QTimer.singleShot(0, self.fit_popup)
        self.update()

    def popup_content_height(self, width):
        content = self.scroll.widget()
        if content is None:
            return 360
        self.body.ensurePolished()
        content.ensurePolished()
        root = self.body.layout()
        margins = root.contentsMargins()
        available_width = max(1, width - margins.left() - margins.right())
        content_width = max(1, available_width - 2 * self.scroll.frameWidth() - self.scroll.verticalScrollBar().sizeHint().width())
        content.layout().activate()
        content_height = content.layout().heightForWidth(content_width) if content.layout().hasHeightForWidth() else content.layout().sizeHint().height()
        chrome_height = margins.top() + margins.bottom() + max(0, root.spacing()) * (root.count() - 1)
        for index in range(root.count()):
            item = root.itemAt(index)
            if item.widget() is self.scroll:
                continue
            chrome_height += item.heightForWidth(available_width) if item.hasHeightForWidth() else item.sizeHint().height()
        return max(280, content_height + chrome_height + 12)

    def fit_popup(self):
        if not self.expanded:
            return
        screen = QApplication.screenAt(self.anchor) or QApplication.primaryScreen()
        area = screen_area(screen)
        geometry = popup_bounds(self.geometry(), area)
        geometry = popup_bounds(self.geometry(), area, self.popup_content_height(geometry.width()))
        if self.body.geometry() != geometry:
            self.body.setGeometry(geometry)

    def collapse(self, _checked=False):
        self.set_pinned(False)
        self.expanded = False
        self.panel_inside = False
        self.suppressed = self.pointer_inside
        self.enter_timer.stop()
        self.leave_timer.stop()
        self.body.hide()
        self.update()

    def closeEvent(self, event):
        self.enter_timer.stop()
        self.leave_timer.stop()
        self.pointer_timer.stop()
        self.body.hide()
        super().closeEvent(event)

    def enterEvent(self, event):
        # Native crossing events work when the cursor crosses between Wayland
        # apps and this XWayland window, without polling a cached global point.
        self.native_leave_latched = False
        self.pointer_entered()
        super().enterEvent(event)

    def pointer_entered(self):
        self.pointer_inside = True
        self.leave_timer.stop()
        if not self.expanded and not self.pointer_down and not self.suppressed and not self.menu_open:
            self.enter_timer.start(HOVER_DELAY_MS)

    def leaveEvent(self, event):
        # XWayland may retain the last in-window coordinates after the real
        # pointer moves onto a Wayland surface. Never let that stale sample
        # cancel this native leave; wait for Enter or an outside/inside crossing.
        self.native_leave_latched = True
        self.pointer_left()
        super().leaveEvent(event)

    def pointer_left(self):
        self.pointer_inside = False
        self.suppressed = False
        self.enter_timer.stop()
        self.arm_collapse()

    def panel_entered(self):
        self.panel_inside = True
        self.leave_timer.stop()

    def panel_left(self):
        self.panel_inside = False
        self.arm_collapse()

    def arm_collapse(self):
        if self.expanded and not self.over_either() and not self.pinned and not self.menu_open and not self.pointer_down and not self.leave_timer.isActive():
            self.leave_timer.start(COLLAPSE_DELAY_MS)

    def poll_pointer(self):
        sample = self.pointer_probe.sample(self.winId())
        if sample is None or self.menu_open:
            return
        inside, button_held = sample
        if self.pointer_down:
            qt_button_held = bool(QApplication.mouseButtons() & Qt.MouseButton.LeftButton)
            if not button_held and not qt_button_held and time.monotonic() - self.drag_last_event >= .2:
                self.finish_drag()
            else:
                return
        if not inside:
            self.native_leave_latched = False
            if not self.pointer_down:
                self.suppressed = False
        if not (inside and self.native_leave_latched):
            if inside != self.pointer_inside:
                self.pointer_entered() if inside else self.pointer_left()
            elif inside and not self.expanded and not self.pointer_down and not self.suppressed and not self.enter_timer.isActive():
                self.enter_timer.start(HOVER_DELAY_MS)
        if self.expanded:
            panel_sample = self.pointer_probe.sample(self.body.winId())
            if panel_sample is not None:
                in_panel = panel_sample[0]
                if not in_panel:
                    self.panel_leave_latched = False
                if not (in_panel and self.panel_leave_latched) and in_panel != self.panel_inside:
                    self.panel_entered() if in_panel else self.panel_left()
            self.arm_collapse()

    def expand_if_hovered(self):
        if self.pointer_inside and not self.pointer_down and not self.menu_open and not self.suppressed:
            self.expand()

    def collapse_if_outside(self):
        if not self.over_either() and not self.pinned and not self.pointer_down and not self.menu_open:
            self.collapse()

    def mousePressEvent(self, event):
        if event.button() == Qt.MouseButton.LeftButton:
            self.begin_drag(event.globalPosition().toPoint(), event.position().toPoint())
            event.accept()
        else:
            super().mousePressEvent(event)

    def begin_drag(self, point, local_point=None):
        self.pointer_down = True
        self.dragging = False
        self.collapse()
        self.suppressed = True
        self.enter_timer.stop()
        self.leave_timer.stop()
        self.press_at = QPoint(point)
        self.drag_grab_offset = QPoint(local_point) if local_point is not None else self.mapFromGlobal(point)
        self.drag_start = QPoint(self.anchor)
        self.drag_last_event = time.monotonic()
        self.grabMouse()

    def continue_drag(self, point, local_point=None):
        if not self.pointer_down:
            return
        self.drag_last_event = time.monotonic()
        # Keep the exact grabbed point under the cursor. On scaled XWayland
        # desktops, global event coordinates may use a different screen origin;
        # local event positions and widget.pos() share the widget's coordinate
        # space and don't accumulate that mismatch.
        position = self.pos() + local_point - self.drag_grab_offset if local_point is not None else self.drag_start + point - self.press_at
        delta = position - self.drag_start
        if delta.manhattanLength() >= QApplication.startDragDistance():
            self.dragging = True
        if not self.dragging:
            return
        center = position + QPoint(BALL // 2, BALL // 2)
        screen = QApplication.screenAt(center) or QApplication.screenAt(point) or self.screen()
        area = screen_area(screen)
        position = bound(position, (BALL, BALL), area)
        self.anchor = QPoint(position)
        self.move(position)

    def mouseMoveEvent(self, event):
        if self.pointer_down:
            self.continue_drag(event.globalPosition().toPoint(), event.position().toPoint())
            event.accept()
        else:
            super().mouseMoveEvent(event)

    def mouseReleaseEvent(self, event):
        if event.button() == Qt.MouseButton.LeftButton and self.pointer_down:
            self.continue_drag(event.globalPosition().toPoint(), event.position().toPoint())
            self.finish_drag()
            event.accept()
        else:
            super().mouseReleaseEvent(event)

    def save_position(self):
        self.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        temporary = self.state_dir / "position.tmp"
        temporary.write_text(json.dumps({"x": self.anchor.x(), "y": self.anchor.y()}))
        temporary.replace(self.state_dir / "position.json")

    def finish_drag(self):
        if not self.pointer_down:
            return
        moved = self.dragging
        self.pointer_down = False
        self.dragging = False
        self.releaseMouse()
        if moved:
            self.save_position()
        if self.bounds_pending:
            self.refresh_screen_bounds()
        # Dropping never reopens the panel. The next genuine leave and re-enter
        # is a new hover gesture, independent of how long the drag took.
        self.suppressed = True
        self.enter_timer.stop()
        self.leave_timer.stop()

    def contextMenuEvent(self, event):
        menu = QMenu(self)
        menu.addAction("Open usage monitor", self.expand)
        pin = menu.addAction("Keep monitor open")
        pin.setCheckable(True)
        pin.setChecked(self.pinned)
        pin.triggered.connect(self.set_pinned)
        menu.addAction("Account usage in browser", lambda: QDesktopServices.openUrl(QUrl(self.client.base + "/#usage")))
        menu.addSeparator()
        menu.addAction("Quit mini ball", QApplication.quit)
        self.menu_open = True
        self.enter_timer.stop()
        self.leave_timer.stop()
        menu.exec(event.globalPos())
        self.menu_open = False
        self.arm_collapse()

    def current_frame(self):
        frames = ball_frames(self.snapshot, self.online)
        self.rotation_index %= len(frames)
        return frames[self.rotation_index]

    def rotate_frame(self):
        if not self.expanded:
            self.rotation_index = (self.rotation_index + 1) % len(ball_frames(self.snapshot, self.online))
            self.update()

    def paintEvent(self, _event):
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        indicators = account_indicators(self.snapshot, self.online)
        frame = self.current_frame()
        self.setAccessibleDescription(frame["description"])
        painter.setBrush(QColor("#141c1a"))
        painter.setPen(QPen(QColor("#3d5049"), 1))
        painter.drawEllipse(QRectF(2, 2, 50, 50))
        painter.setBrush(Qt.BrushStyle.NoBrush)
        ring = QRectF(6, 6, 42, 42)
        if self.rotation_index != 0:
            painter.setPen(QPen(QColor("#2a3933"), 2.5))
            painter.drawEllipse(ring)
            if frame["remaining"] is not None:
                painter.setPen(QPen(QColor(frame["color"]), 2.5, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
                painter.drawArc(ring, 90 * 16, -round(360 * 16 * frame["remaining"] / 100))
        elif not indicators:
            painter.setPen(QPen(QColor("#2a3933"), 2.5))
            painter.drawEllipse(ring)
        else:
            sector = 360 / len(indicators)
            gap = min(12, sector * .2)
            for index, indicator in enumerate(indicators):
                start = 90 - index * sector - gap / 2
                span = sector - gap
                painter.setPen(QPen(QColor("#2a3933"), 2.5, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
                painter.drawArc(ring, round(start * 16), -round(span * 16))
                remaining = indicator["remaining"]
                if remaining is None:
                    # A complete dashed segment is a status marker, not allowance.
                    painter.setPen(QPen(QColor(indicator["color"]), 2, Qt.PenStyle.DotLine, Qt.PenCapStyle.RoundCap))
                    painter.drawArc(ring, round(start * 16), -round(span * 16))
                else:
                    painter.setPen(QPen(QColor(indicator["color"]), 2.5, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
                    painter.drawArc(ring, round(start * 16), -round(span * 16 * remaining / 100))
        font = QFont("Sans Serif")
        font.setPixelSize(14 if len(frame["value"]) >= 4 else 17)
        font.setWeight(QFont.Weight.DemiBold)
        painter.setFont(font)
        painter.setPen(QColor(frame["color"]))
        painter.drawText(QRectF(6, 16, 42, 23), Qt.AlignmentFlag.AlignCenter, frame["value"])
        font.setPixelSize(7)
        font.setWeight(QFont.Weight.DemiBold)
        painter.setFont(font)
        painter.setPen(QColor("#a4b9ad"))
        painter.drawText(QRectF(6, 8, 42, 12), Qt.AlignmentFlag.AlignCenter, frame["title"])
        font.setPixelSize(6)
        font.setWeight(QFont.Weight.Medium)
        font.setLetterSpacing(QFont.SpacingType.AbsoluteSpacing, .6)
        painter.setFont(font)
        painter.setPen(QColor("#91a69b"))
        painter.drawText(QRectF(6, 35, 42, 10), Qt.AlignmentFlag.AlignCenter, frame["caption"])

    def request(self, route, body, callback):
        future = self.pool.submit(self.client.request, route, body)
        future.add_done_callback(lambda done: self.response.emit(callback, *done.result()))

    def refresh_state(self):
        if self.test or self.inflight:
            return
        self.inflight = True
        def complete(code, data):
            self.inflight = False
            if code == 200 and isinstance(data.get("accounts"), list):
                self.online = True
                self.snapshot = data
                self.manual_at = max(self.manual_at, time.time() + max(0, data["manualAvailableAt"] - data["serverTime"]))
                if not self.ready_recorded:
                    self.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
                    (self.state_dir / "ready.json").write_text(json.dumps({"pid": os.getpid(), "connectedAt": time.time()}))
                    self.ready_recorded = True
                self.offset = data.get("serverTime", time.time()) - time.time()
                self.render()
                self.notify_resets()
            elif code == 401:
                self.online = False
                self.connection.setText("Waiting for Codex Status sign-in…")
            else:
                self.online = False
                self.connection.setText("Collector disconnected · keeping the last reading")
            self.update()
        self.request("/api/usage", None, complete)

    def manual_refresh(self):
        if time.time() < self.manual_at or not self.online:
            return
        self.manual_at = time.time() + 30
        def complete(code, data):
            self.manual_at = time.time() + data.get("retryAfter", 30)
            QTimer.singleShot(800, self.refresh_state)
        self.request("/api/usage/refresh", {}, complete)

    def manual_reset(self, account_id):
        if account_id in self.reset_pending or not self.online:
            return
        self.reset_pending.add(account_id)
        self.tick()
        def complete(code, data):
            self.reset_pending.discard(account_id)
            if code != 202:
                self.connection.setText("Reset request failed · check the account before retrying")
            QTimer.singleShot(800, self.refresh_state)
        self.request("/api/usage/reset", {"accountId": account_id}, complete)

    @staticmethod
    def label(text, style=""):
        label = QLabel(str(text))
        label.setTextFormat(Qt.TextFormat.PlainText)
        label.setWordWrap(True)
        if style:
            label.setStyleSheet(style)
        return label

    def notify_resets(self):
        if self.test or not self.online:
            return
        changed = False
        for key, alias, body in reset_notifications(self.snapshot, time.time() + self.offset):
            key = hashlib.sha256(key.encode()).hexdigest()
            if key in self.notified_resets:
                continue
            try:
                child = subprocess.Popen(["notify-send", "--app-name=Codex Status", "--expire-time=15000", "--", f"{alias} · Codex reset", body], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                # Reap without blocking the Qt event loop.
                timer = QTimer(self)
                timer.setInterval(1000)
                def reap(process=child, waiter=timer, deadline=time.monotonic() + 10):
                    if process.poll() is not None:
                        waiter.stop()
                        waiter.deleteLater()
                    elif time.monotonic() >= deadline:
                        process.kill()
                timer.timeout.connect(reap)
                timer.start()
                self.notified_resets.add(key)
                changed = True
            except OSError:
                continue
        if not changed:
            return
        try:
            self.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            target = self.state_dir / "reset-notifications.json"
            temp = target.with_suffix(".tmp")
            temp.write_text(json.dumps(sorted(self.notified_resets)[-1000:]))
            temp.chmod(0o600)
            temp.replace(target)
        except OSError:
            pass

    def render(self):
        position = self.scroll.verticalScrollBar().value()
        container = QWidget()
        layout = QVBoxLayout(container)
        layout.setContentsMargins(0, 0, 0, 0)
        self.counters, self.refresh_labels, self.reset_labels, self.reset_buttons = [], [], [], []
        data = self.snapshot
        self.connection.setText("DEMO · synthetic data" if data.get("demo") else "Polling paused" if data.get("paused") else "Local collector connected")
        threshold = data.get("lowAllowancePercent", 20)
        for account_number, account in enumerate(sorted(data["accounts"], key=lambda a: a.get("alias", "")), 1):
            frame = QFrame()
            frame.setObjectName("account")
            rows = QVBoxLayout(frame)
            rows.setContentsMargins(12, 11, 12, 11)
            rows.addWidget(self.label(f"A{account_number} · {account.get('alias', 'Account')}", "font-size:14px; font-weight:600;"))
            plans = list(dict.fromkeys(b.get("planType") for b in account.get("buckets", []) if b.get("planType")))
            if plans:
                rows.addWidget(self.label(" · ".join(p.replace('_', ' ').title() for p in plans), "font-size:10px; color:#9bcab0;"))
            if account.get("status") in ("login_required", "unsupported_auth"):
                rows.addWidget(self.label("Login required · open Account usage", "color:#e0a8d1; font-size:10px;"))
            elif account.get("stale"):
                rows.addWidget(self.label("Stale data · last successful reading", "color:#ddbf8b; font-size:10px;"))
            resets = self.label("", "font-size:10px; color:#ddbf8b; margin-top:5px;")
            self.reset_labels.append((resets, account))
            rows.addWidget(resets)
            if account.get("source") != "machine":
                use_reset = QPushButton("Use reset")
                use_reset.clicked.connect(lambda checked=False, account_id=account.get("id"): self.manual_reset(account_id))
                self.reset_buttons.append((use_reset, account))
                rows.addWidget(use_reset, alignment=Qt.AlignmentFlag.AlignLeft)
            for bucket in quota_buckets(account):
                name = bucket.get("name") or bucket.get("id")
                rows.addWidget(self.label("Codex" if name == "codex" else name, "color:#a5bbad; font-size:10px; margin-top:5px;"))
                if not bucket.get("windows"):
                    rows.addWidget(self.label("No quota windows returned", "color:#8d9e92;"))
                for window in bucket.get("windows", []):
                    left = window.get("remainingPercent")
                    low = isinstance(left, (int, float)) and left <= threshold
                    amount = f"{left:g}% left" if isinstance(left, (int, float)) else "Unknown allowance"
                    rows.addWidget(self.label(f"{duration(window.get('windowDurationMins'))}    {amount}", "color:#efc583;" if low else ""))
                    bar = QProgressBar()
                    bar.setRange(0, 100)
                    bar.setValue(max(0, min(100, round(left))) if isinstance(left, (int, float)) else 0)
                    bar.setTextVisible(False)
                    if low:
                        bar.setStyleSheet("QProgressBar::chunk { background:#e1b779; }")
                    rows.addWidget(bar)
                    reset = window.get("resetsAt")
                    counter = self.label("", "font-size:10px; color:#a5b8ac;")
                    self.counters.append((counter, reset))
                    rows.addWidget(counter)
                    if isinstance(reset, (int, float)):
                        try:
                            rows.addWidget(self.label(datetime.fromtimestamp(reset).astimezone().strftime("%b %d, %H:%M %Z"), "font-size:10px; color:#809989;"))
                        except (ValueError, OverflowError, OSError):
                            pass
            refreshed = self.label("", "font-size:9px; color:#899f91; margin-top:6px;")
            self.refresh_labels.append((refreshed, account.get("lastSuccessAt")))
            rows.addWidget(refreshed)
            layout.addWidget(frame)
        if not data["accounts"]:
            layout.addWidget(self.label("Open Usage in Codex Status to add an account."))
        layout.addStretch()
        old = self.scroll.takeWidget()
        if old:
            old.deleteLater()
        self.scroll.setWidget(container)
        self.scroll.verticalScrollBar().setValue(position)
        self.tick()
        if self.expanded:
            QTimer.singleShot(0, self.fit_popup)

    def tick(self):
        now = time.time() + self.offset
        for label, account in self.reset_labels:
            label.setText(reset_credit_lines(account, self.snapshot, self.online, now))
        for button, account in self.reset_buttons:
            summary = account.get("resetCredits") or {}
            eligible = account.get("canReset", False) and summary.get("availableCount", 0) > 0 and any(
                c.get("status") == "available" and c.get("resetType") == "codexRateLimits" and
                isinstance(c.get("expiresAt"), (int, float)) and c["expiresAt"] > now
                for c in summary.get("credits") or [])
            button.setEnabled(bool(self.online and not self.snapshot.get("demo") and not self.snapshot.get("paused") and
                not account.get("stale") and not account.get("refreshing") and not account.get("resetAutomationError") and
                account.get("id") not in self.reset_pending and eligible))
        for label, reset in self.counters:
            label.setText(countdown(reset, now))
        for label, success in self.refresh_labels:
            if isinstance(success, (int, float)):
                label.setText(f"Updated {max(0, int((now - success) / 60))}m ago · " + datetime.fromtimestamp(success).astimezone().strftime("%H:%M:%S"))
            else:
                label.setText("No successful refresh yet")
        self.zone.setText("Local time · " + datetime.now().astimezone().strftime("%Z (UTC%z)"))
        self.refresh_button.setEnabled(self.online and not (self.snapshot or {}).get("paused") and time.time() >= self.manual_at)


def main():
    os.umask(0o077)
    app = QApplication(sys.argv)
    app.setApplicationName("codex-status-usage-widget")
    widget = UsageBall()
    widget.show()
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
