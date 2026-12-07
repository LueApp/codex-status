#!/usr/bin/env python3
"""Enable or disable the optional Codex Status widget for this desktop user."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

UNIT = "codex-status-usage-widget.service"
RULES = {"codex-status-mini-ball": "Codex Status Mini Ball", "codex-status-monitor": "Codex Status Monitor"}


def systemctl(*args):
    return subprocess.check_output(["systemctl", "--user", *args], text=True, timeout=10, stderr=subprocess.DEVNULL).strip()


def desktop_rules(enable):
    if not shutil.which("kwriteconfig6") or not shutil.which("kreadconfig6"):
        return
    filename = ["--file", "kwinrulesrc"]
    current = subprocess.check_output(["kreadconfig6", *filename, "--group", "General", "--key", "rules"], text=True).strip()
    groups = [group for group in current.split(",") if group and group not in RULES]
    for group, title in RULES.items():
        writer = ["kwriteconfig6", *filename, "--group", group]
        keys = {"Description": title, "title": title, "titlematch": "1", "above": "true", "aboverule": "2",
                    "skiptaskbar": "true", "skiptaskbarrule": "2", "skippager": "true", "skippagerrule": "2",
                    "skipswitcher": "true", "skipswitcherrule": "2"}
        if enable:
            for key, value in keys.items():
                subprocess.run([*writer, "--key", key, value], check=True)
            groups.append(group)
        else:
            for key in keys:
                subprocess.run([*writer, "--key", key, "--delete"], check=True)
    for key, value in (("rules", ",".join(groups)), ("count", str(len(groups)))):
        subprocess.run(["kwriteconfig6", *filename, "--group", "General", "--key", key, value], check=True)
    if shutil.which("qdbus6"):
        subprocess.run(["qdbus6", "org.kde.KWin", "/KWin", "reconfigure"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def quote_unit(value):
    return '"' + str(value).replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%") + '"'


def configure(enable):
    home = Path.home()
    unit = home / ".config/systemd/user" / UNIT
    if not enable:
        if unit.exists():
            systemctl("disable", "--now", UNIT)
            unit.unlink()
            systemctl("daemon-reload")
        desktop_rules(False)
        return "Desktop mini ball disabled."
    desktop_env = {line.partition("=")[0] for line in systemctl("show-environment").splitlines()}
    if "DISPLAY" not in desktop_env:
        if not os.environ.get("DISPLAY"):
            raise RuntimeError("Open a Linux graphical session on the service machine first.")
        systemctl("import-environment", *[k for k in ("DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY") if os.environ.get(k)])
    candidates = dict.fromkeys(["/usr/bin/python3", sys.executable, shutil.which("python3")])
    python = next((p for p in candidates if p and Path(p).is_file() and subprocess.run(
        [p, "-c", "from PyQt6 import QtWidgets"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0), None)
    if not python:
        raise RuntimeError("Install the desktop's Python 3 PyQt6 package, then enable the mini ball again.")
    viewer = Path(__file__).resolve().with_name("widget.py")
    unit.parent.mkdir(parents=True, exist_ok=True)
    unit.write_text("\n".join([
        "[Unit]", "Description=Codex Status usage mini ball", "After=graphical-session.target codex-status.service",
        "PartOf=graphical-session.target", "", "[Service]", "Type=simple",
        f"ExecStart={quote_unit(python)} -B {quote_unit(viewer)}", "Environment=QT_QPA_PLATFORM=xcb",
        "UMask=0077", "Restart=on-failure", "RestartSec=3", "", "[Install]", "WantedBy=graphical-session.target", "",
    ]))
    desktop_rules(True)
    systemctl("daemon-reload")
    systemctl("enable", UNIT)
    systemctl("restart", UNIT)
    marker = home / ".local/share/codex-status/usage-widget/ready.json"
    for _ in range(40):
        try:
            pid = int(systemctl("show", UNIT, "-p", "MainPID", "--value"))
            if pid > 0 and json.loads(marker.read_text()).get("pid") == pid:
                return "Desktop mini ball connected to Codex Status."
        except (OSError, ValueError):
            pass
        time.sleep(.25)
    raise RuntimeError("Mini ball enabled. Its connection is pending. Check the desktop session and Codex Status service.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["enable", "disable"])
    os.umask(0o077)
    try:
        print(configure(parser.parse_args().action == "enable"))
    except RuntimeError as error:
        print(error, file=sys.stderr)
        sys.exit(1)
    except (OSError, subprocess.SubprocessError):
        print("Could not configure the widget. Check the machine's systemd user session.", file=sys.stderr)
        sys.exit(1)
