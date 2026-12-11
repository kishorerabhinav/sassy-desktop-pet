#!/usr/bin/env python3
"""Add / remove Sassy's status hooks in ~/.claude/settings.json.
  python3 install-hooks.py --dry-run     show the diff only
  python3 install-hooks.py               back up settings.json, then install
  python3 install-hooks.py --uninstall   back up, then remove Sassy's entries
Existing hooks are never touched."""
import json, os, shutil, sys, time, difflib
if hasattr(sys.stdout, "reconfigure"): sys.stdout.reconfigure(encoding="utf-8")
SETTINGS = os.path.expanduser("~/.claude/settings.json")
TARGET = os.path.expanduser("~/.claude-pet/sassy-hook.py")
SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sassy-hook.py")
if os.name == "nt":
    # hooks run through Git Bash or cmd on Windows: quoted absolute paths with forward slashes work in both
    CMD = '"%s" "%s"' % (sys.executable.replace("\\", "/"), TARGET.replace("\\", "/"))
else:
    CMD = "python3 " + TARGET
EVENTS = ["UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop", "StopFailure", "SessionEnd", "PermissionRequest"]
# PermissionRequest (approval) and Stop ("Reply from Sassy") wait up to ~9.5 min for you in Sassy.
TIMEOUT = {"PermissionRequest": 600, "Stop": 600}
dry, uninstall = "--dry-run" in sys.argv, "--uninstall" in sys.argv
old_text = open(SETTINGS, encoding="utf-8").read() if os.path.exists(SETTINGS) else "{}"
cfg = json.loads(old_text)
hooks = cfg.setdefault("hooks", {})
for ev in sorted(set(EVENTS) | set(hooks)) if uninstall else EVENTS:
    groups = [g for g in hooks.get(ev, []) if not any("sassy-hook.py" in h.get("command", "") for h in g.get("hooks", []))]
    if not uninstall:
        g = {"hooks": [{"type": "command", "command": CMD, "timeout": TIMEOUT.get(ev, 5)}]}
        if ev in ("PreToolUse", "PostToolUse", "PermissionRequest"): g = {"matcher": "*", **g}
        groups.append(g)
    if groups: hooks[ev] = groups
    else: hooks.pop(ev, None)
if not hooks: cfg.pop("hooks")
new_text = json.dumps(cfg, indent=2, ensure_ascii=False) + "\n"
diff = "".join(difflib.unified_diff(old_text.splitlines(True), new_text.splitlines(True), "settings.json (current)", "settings.json (new)"))
print(diff or "No changes.")
if dry or not diff: sys.exit(0)
bak = SETTINGS + ".bak_sassy_" + time.strftime("%Y%m%d_%H%M%S")
if os.path.exists(SETTINGS): shutil.copy2(SETTINGS, bak); print("Backup:", bak)
if not uninstall:
    os.makedirs(os.path.dirname(TARGET), exist_ok=True); shutil.copy2(SRC, TARGET)
os.makedirs(os.path.dirname(SETTINGS), exist_ok=True)
open(SETTINGS, "w", encoding="utf-8", newline="").write(new_text)
print("Done. New Claude sessions pick this up; restart open ones.")
