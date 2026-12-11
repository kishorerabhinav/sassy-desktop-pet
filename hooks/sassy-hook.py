#!/usr/bin/env python3
"""Claude Code hook -> writes a status file Sassy reads, so the pet (and its Terminal
sessions panel) mirrors terminal / Claude.app sessions: live step feed, final reply,
and permission prompts you can answer from Sassy.

Never breaks Claude: always exits 0. It prints only for PermissionRequest (when you
answered in Sassy) and for Stop (when "Reply from Sassy" is on and you replied there:
the reply goes back to Claude as the next instruction). Otherwise the terminal is untouched."""
import json, os, re, sys, time
try:
    import fcntl                          # macOS / Linux
except ImportError:                       # Windows
    fcntl = None
    import msvcrt

ROOT = os.path.expanduser("~/.claude-pet")
SESS = os.path.join(ROOT, "sessions")
ANS = os.path.join(ROOT, "answers")
ALIVE = os.path.join(ROOT, "alive")       # Sassy touches this every second while running
HOLD = os.path.join(ROOT, "replyhold")    # <sid> flag: "Reply from Sassy" is on for that session
REPLIES = os.path.join(ROOT, "replies")   # <sid>.json: {"text": ...} written by Sassy
PERM_WAIT = 570                           # seconds to wait for an answer in Sassy (hook timeout is 600)
MAX_LOG = 40
CLIP = 1500


def clip(v, n=CLIP):
    if isinstance(v, str):
        return v if len(v) <= n else v[:n] + "…"
    if isinstance(v, list):
        return [clip(x, n) for x in v[:30]]
    if isinstance(v, dict):
        return {k: clip(x, n) for k, x in list(v.items())[:30]}
    return v


def base(p):
    return os.path.basename(p or "")


def tool_text(n, x):
    if n == "Bash":
        c = (x.get("command") or "").split("\n")[0]
        return "Running: " + (c[:30] + "…" if len(c) > 30 else c)
    if n in ("Edit", "MultiEdit", "NotebookEdit"): return "Editing " + base(x.get("file_path") or x.get("notebook_path"))
    if n == "Write": return "Writing " + base(x.get("file_path"))
    if n == "Read": return "Reading " + base(x.get("file_path"))
    if n in ("Grep", "Glob"): return "Sniffing around…"
    if n in ("WebFetch", "WebSearch"): return "Fetching from the web"
    if n in ("Task", "Agent"): return "Sending a helper pup"
    if n.startswith("mcp__"): return "Using " + n.split("__")[1]
    return "Using " + n


def ask_text(n, x, proj):
    if n == "Bash":
        c = (x.get("command") or "").split("\n")[0]
        return proj + " wants to run: " + (c[:60] + "…" if len(c) > 60 else c)
    if n in ("Edit", "MultiEdit", "Write", "NotebookEdit"): return proj + " wants to edit " + base(x.get("file_path") or x.get("notebook_path"))
    if n == "Read": return proj + " wants to read " + base(x.get("file_path"))
    if n == "WebFetch": return proj + " wants to fetch " + (x.get("url") or "")[:60]
    if n.startswith("mcp__"): return proj + " wants to use " + " · ".join(n.split("__")[1:3])
    return proj + " wants to use " + n


def last_reply(d):
    """Claude's final text for this turn: from the Stop payload if present, else the transcript tail."""
    m = d.get("last_assistant_message")
    if isinstance(m, str) and m.strip():
        return m
    tp = d.get("transcript_path")
    if not tp or not os.path.exists(tp):
        return ""
    try:
        with open(tp, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - 400_000))
            lines = f.read().decode("utf-8", "replace").splitlines()
    except Exception:
        return ""
    for l in reversed(lines):
        try:
            o = json.loads(l)
        except Exception:
            continue
        if o.get("type") != "assistant" or o.get("isSidechain"):
            continue
        texts = [b.get("text", "") for b in (o.get("message") or {}).get("content") or []
                 if isinstance(b, dict) and b.get("type") == "text" and b.get("text", "").strip()]
        if texts:
            return "\n\n".join(texts)
    return ""


class Session:
    """Read-modify-write of one session file under an exclusive lock."""
    def __init__(self, sid):
        os.makedirs(SESS, exist_ok=True)
        self.path = os.path.join(SESS, sid + ".json")
        self.lockf = open(self.path + ".lock", "a+")

    def _lock(self):
        if fcntl:
            fcntl.flock(self.lockf, fcntl.LOCK_EX)
            return
        self.lockf.seek(0)
        end = time.time() + 10
        while True:
            try:
                msvcrt.locking(self.lockf.fileno(), msvcrt.LK_NBLCK, 1)
                return
            except OSError:
                if time.time() > end: return          # never hang Claude: carry on unlocked
                time.sleep(0.02)

    def _unlock(self):
        try:
            if fcntl:
                fcntl.flock(self.lockf, fcntl.LOCK_UN)
            else:
                self.lockf.seek(0)
                msvcrt.locking(self.lockf.fileno(), msvcrt.LK_UNLCK, 1)
        except OSError:
            pass
        self.lockf.close()

    def __enter__(self):
        self._lock()
        try:
            with open(self.path, encoding="utf-8") as f: self.rec = json.load(f)
        except Exception:
            self.rec = {}
        return self.rec

    def __exit__(self, *a):
        tmp = self.path + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f: json.dump(self.rec, f)
            for i in range(40):                       # Windows: a reader may hold the file for a moment
                try:
                    os.replace(tmp, self.path)
                    break
                except PermissionError:
                    time.sleep(0.025)
        finally:
            self._unlock()


def sassy_running():
    try:
        return time.time() - os.path.getmtime(ALIVE) < 5
    except OSError:
        return False


def permission_request(d, sid, proj):
    """Show the prompt in Sassy and wait for the answer. No answer -> fall through to the terminal prompt."""
    if os.environ.get("SASSY_CHILD") or not sassy_running():
        return None
    name, x = d.get("tool_name", ""), d.get("tool_input") or {}
    pid = "p%d" % int(time.time() * 1000)
    os.makedirs(ANS, exist_ok=True)
    ans_path = os.path.join(ANS, sid + "." + pid + ".json")
    with Session(sid) as r:
        r.setdefault("pending", []).append({"id": pid, "tool_name": name, "tool_input": clip(x, 4000),
                                            "suggestions": d.get("permission_suggestions") or [], "ts": time.time()})
        r["state"], r["text"], r["ts"] = "waiting", "Woof! " + ask_text(name, x, proj), time.time()
        log(r, {"kind": "ask", "text": ask_text(name, x, proj)})
    ans = None
    end = time.time() + PERM_WAIT
    try:
        while time.time() < end:
            if os.path.exists(ans_path):
                try:
                    with open(ans_path, encoding="utf-8") as f: ans = json.load(f)
                except Exception:
                    ans = None
                try: os.remove(ans_path)
                except OSError: pass
                break
            if not sassy_running():
                break
            time.sleep(0.25)
    finally:
        with Session(sid) as r:
            r["pending"] = [p for p in r.get("pending", []) if p.get("id") != pid]
            if not r["pending"]:
                r["state"], r["text"], r["ts"] = "working", "On it… (" + proj + ")", time.time()
            if ans and ans.get("behavior") in ("allow", "deny"):
                log(r, {"kind": "answer", "text": ("✓ Allowed in Sassy" if ans["behavior"] == "allow" else "✕ Denied in Sassy")})
            else:
                log(r, {"kind": "answer", "text": "↪ Answer it in the terminal"})
    if not ans or ans.get("behavior") not in ("allow", "deny"):
        return None
    dec = {"behavior": ans["behavior"]}
    if ans["behavior"] == "allow":
        if ans.get("updatedPermissions"): dec["updatedPermissions"] = ans["updatedPermissions"]
        # AskUserQuestion answers / edited plans come back as a full replacement input
        if isinstance(ans.get("updatedInput"), dict): dec["updatedInput"] = ans["updatedInput"]
    else:
        dec["message"] = ans.get("message") or "The user denied this. Don't do it; ask what they want instead."
    return {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": dec}}


def dir_flag(cwd):
    """Folder-wide 'Reply from Sassy' flag (Sassy's 'Always for this folder'); same encoding as main.swift."""
    return os.path.join(HOLD, "dir-" + re.sub(r"[^A-Za-z0-9]", "-", cwd or ""))


def stop_hold(sid, proj, cwd):
    """'Reply from Sassy' is on: hold the turn open until a reply arrives in Sassy, then hand it
    to Claude as its next instruction. Toggle off / Sassy quits / timeout -> let the terminal go."""
    flags = [os.path.join(HOLD, sid)] + ([dir_flag(cwd)] if cwd else [])
    held = lambda: any(os.path.exists(f) for f in flags)
    if os.environ.get("SASSY_CHILD") or not held() or not sassy_running():
        return None
    rp = os.path.join(REPLIES, sid + ".json")
    try: os.remove(rp)                    # never deliver a stale reply
    except OSError: pass
    with Session(sid) as r:
        r["awaiting_reply"] = True
        # "waiting" tops the pet's priority list: bubble + worried pose, and a click opens this tab
        r["state"], r["text"], r["ts"] = "waiting", "Woof! Reply to " + proj, time.time()
    text = ""
    end = time.time() + PERM_WAIT
    try:
        while time.time() < end:
            if os.path.exists(rp):
                try:
                    with open(rp, encoding="utf-8") as f: text = (json.load(f).get("text") or "").strip()
                except Exception:
                    text = ""
                try: os.remove(rp)
                except OSError: pass
                if text: break
            if not held() or not sassy_running():
                break
            time.sleep(0.25)
    finally:
        with Session(sid) as r:
            r.pop("awaiting_reply", None)
            if text:
                r["log"], r["reply"], r["prompt"] = [], "", clip(text, 4000)
                log(r, {"kind": "prompt", "text": clip(text, 600)})
                log(r, {"kind": "note", "text": "↩ Replied from Sassy"})
                r["state"], r["text"], r["ts"], r["since"] = "working", "Thinking… (" + proj + ")", time.time(), time.time()
            elif r.get("state") == "waiting" and not r.get("pending"):
                r["state"], r["text"], r["ts"] = "done", "Done in " + proj, time.time()
    if not text:
        return None
    return {"decision": "block", "reason": text}


def host_term():
    t = os.environ.get("TERM_PROGRAM", "")
    if not t and os.environ.get("WT_SESSION"): t = "WindowsTerminal"
    return t


def host_app():
    """The app this session runs in, so Sassy can bring it to the front (a bundle id on macOS)."""
    a = os.environ.get("__CFBundleIdentifier", "")
    if a or os.name != "nt": return a
    if "desktop" in os.environ.get("CLAUDE_CODE_ENTRYPOINT", "").lower(): return "win:Claude"
    t = host_term()
    return "win:" + {"vscode": "Code", "WindowsTerminal": "WindowsTerminal"}.get(t, t) if t else ""


def log(r, entry):
    entry.setdefault("t", time.time())
    L = r.setdefault("log", [])
    L.append(entry)
    del L[:-MAX_LOG]


def main():
    try:
        d = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"))
    except Exception:
        return
    sid = d.get("session_id") or "unknown"
    ev = d.get("hook_event_name", "")
    proj = base(d.get("cwd"))
    if ev == "SessionEnd":
        p = os.path.join(SESS, sid + ".json")
        for f in (p, p + ".lock", os.path.join(HOLD, sid), os.path.join(REPLIES, sid + ".json")):
            try: os.remove(f)
            except FileNotFoundError: pass
        return
    if ev == "PermissionRequest":
        out = permission_request(d, sid, proj)
        if out: print(json.dumps(out))
        return
    name, x = d.get("tool_name", ""), d.get("tool_input") or {}
    if ev == "UserPromptSubmit": state, text = "working", "Thinking… (" + proj + ")"
    elif ev == "PreToolUse": state, text = "working", tool_text(name, x)
    elif ev in ("PostToolUse", "PostToolUseFailure"): state, text = "working", "Thinking… (" + proj + ")"
    elif ev == "Notification":
        nt = d.get("notification_type", "")
        if nt in ("idle_prompt", "auth_success"): return
        state, text = "waiting", "Woof! " + proj + " needs you"
    elif ev == "Stop": state, text = "done", "Done in " + proj
    elif ev == "StopFailure": state, text = "error", "Hmm, " + proj + " hit an error"
    else: return
    with Session(sid) as r:
        prev = r.get("state")
        since = r.get("since") if prev in ("working", "waiting") else None
        if state in ("working", "waiting"):
            if ev == "UserPromptSubmit" or not since: since = time.time()
        else:
            since = None
        if ev == "UserPromptSubmit":
            r["log"], r["reply"], r["prompt"] = [], "", clip(d.get("prompt") or "", 4000)
            log(r, {"kind": "prompt", "text": clip(d.get("prompt") or "", 600)})
        elif ev == "PreToolUse":
            log(r, {"kind": "tool", "id": d.get("tool_use_id", ""), "name": name, "input": clip(x), "status": "run"})
        elif ev in ("PostToolUse", "PostToolUseFailure"):
            tid = d.get("tool_use_id", "")
            resp = d.get("tool_response")
            failed = ev == "PostToolUseFailure" or (isinstance(resp, dict) and (resp.get("is_error") or resp.get("interrupted")))
            for e in reversed(r.get("log", [])):
                if e.get("kind") == "tool" and (e.get("id") == tid or (not tid and e.get("name") == name and e.get("status") == "run")):
                    e["status"] = "err" if failed else "ok"
                    if resp is not None or d.get("error"):
                        rt = d.get("error") or resp
                        if isinstance(rt, dict):
                            rt = rt.get("stdout") or rt.get("content") or rt.get("result") or json.dumps(rt)[:CLIP]
                        e["result"] = clip(rt if isinstance(rt, str) else json.dumps(rt), 1200)
                    break
        elif ev == "Notification":
            log(r, {"kind": "note", "text": clip(d.get("message") or text, 300)})
        elif ev == "Stop":
            for e in r.get("log", []):
                if e.get("status") == "run": e["status"] = "ok"
            r["pending"] = []
            r["reply"] = clip(last_reply(d), 20000)
        elif ev == "StopFailure":
            r["pending"] = []
            log(r, {"kind": "note", "text": clip(d.get("error") or "Error", 300), "level": "error"})
        r.update({"session_id": sid, "state": state, "text": text, "ts": time.time(), "cwd": d.get("cwd", ""),
                  "since": since, "app": host_app(), "term": host_term(), "own": bool(os.environ.get("SASSY_CHILD"))})
        if state != "waiting" and not r.get("pending"):
            r.pop("pending", None)
    if ev == "Stop":
        out = stop_hold(sid, proj, d.get("cwd", ""))
        if out: print(json.dumps(out))


try:
    main()
except Exception:
    pass
sys.exit(0)
