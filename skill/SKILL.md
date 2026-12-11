---
name: claude-desktop-pet
description: Use when building, rebuilding, extending or debugging a floating desktop pet / widget for Claude Code on macOS or Windows (like "Sassy" the Saint Bernard, or Codex-style pets) — an always-on-top animated character that reacts to Claude's state (working, needs approval, done, failed) AND opens a full Claude Code chat window so the user can work without the terminal. Covers the claude CLI stream-json host protocol, permission/question cards, hooks for tracking terminal sessions, moods/animations, synthesized sounds, login item, and testing.
---

# Claude Code Desktop Pet (Sassy playbook)

A native macOS app (AppKit + WKWebView, **no dependencies, no Xcode**: just the Command Line Tools) that:
1. Shows a floating, draggable, animated pet that reacts to Claude Code's state.
2. Clicking the pet (or pressing ⌃⌥Space) opens a chat window that runs a **real Claude Code session**: same skills, MCP servers, CLAUDE.md, memory, slash commands as the terminal.
3. Optionally tracks the user's terminal / Claude.app sessions through Claude Code hooks.

The working reference implementation is in `assets/` (copied from `~/Work/Sassy`, the canonical live project). **Start from the assets. Don't rewrite from scratch.**

| File | Role |
|---|---|
| `assets/src/main.swift` | App: login-shell env, `ClaudeSession` (stream-json process), pet + chat windows, JS bridge, status aggregation, hotkey, sounds (`enum Woof`) |
| `assets/web/pet.html` | The pet: a 3D toon Saint Bernard in three.js (built from spheres/tori, no model files), DOM overlays for bubble, badges, Zzz, dots, hearts, hover dream cloud. API `window.pet.set(state, text, variant)`, `pet.hover()`, `pet.yawn()`, `pet.scale()`, `pet.mini()` |
| `assets/web/vendor/three.min.js` | three.js r128 (MIT), vendored so the pet never needs a CDN. `build.sh` copies `web/vendor` into the bundle |
| `assets/web/chat.html` | Chat UI: markdown, streaming, tool lines, permission / question / plan cards, slash autocomplete, images, todos |
| `assets/hooks/sassy-hook.py` | Hook script: writes `~/.claude-pet/sessions/<session_id>.json` |
| `assets/hooks/install-hooks.py` | Adds or removes hook entries in `~/.claude/settings.json` (`--dry-run`, `--uninstall`, timestamped backup) |
| `assets/build.sh` | `swiftc` → `.app` bundle → ad-hoc codesign → install to `~/Applications` → relaunch |
| `assets/snap.swift` | Offscreen WKWebView → PNG, for previewing moods |

## Workflow

1. **Confirm before building:** pet character and name, target folder (default `~/Work/Sassy`), hotkey. Never copy an existing character (no Codex crab, Clippy and so on). Draw an original one.
2. Copy `assets/` to the project folder. For a renamed pet: `sed -e 's/Sassy/<Name>/g' -e 's/sassy/<name>/g'`, and change `CFBundleIdentifier` in `build.sh`.
3. `./build.sh`. It installs to **`~/Applications`**. A non-admin user can't write to `/Applications` (check `id -Gn | grep -x admin`).
4. Self-test (below), then screenshot.
5. **Hooks only with explicit user approval:** run `install-hooks.py --dry-run`, show the diff, then install. It's a change to the user's global config.
6. Login item: `~/Library/LaunchAgents/<bundle-id>.plist` with `ProgramArguments=[/usr/bin/open,-a,<app path>]`, `RunAtLoad`, `LimitLoadToSessionType=Aqua`. Load it with `launchctl bootstrap gui/$(id -u) <plist>`.

## Windows / cross-platform host (Electron, added 2026-12-11)
`~/Work/Sassy` also has an Electron host (`package.json`, `electron/`) that runs the **same** `web/` pages and `hooks/` on Windows, macOS and Linux. `npm install && npm start`; `npm run dist:win` builds a per-user NSIS installer. Verified on Windows 10 with Electron 45 / CLI 2.1.333:
- `electron/preload.js` exposes `window.webkit.messageHandlers.bridge.postMessage` through `contextBridge`, so the pages are unchanged. On the pet page it also posts `_down/_up/_menu/_hover`; the main process follows `screen.getCursorScreenPoint()` every 12 ms between down and up (drag), else it's a click. `#count, #hubhead, #hublist` are left to the page (same as `passRects`).
- Pet window: frameless, `transparent`, `focusable:false` on Windows (never steals focus), `setAlwaysOnTop(true,'pop-up-menu')` re-asserted every 15 s. Toggle `setResizable(true)` around `setBounds` when it grows for the hub. Coordinates are top-left: keep the bottom-right corner on scale/mini changes with `x += 190*(old-new)`, `y += 260*(old-new)`.
- Chat window: `titleBarStyle:'hidden'` + `titleBarOverlay {height:52}` on Windows. The overlay covers the right ~138 px, so `chat.html` pads `#hdr` by 146 px under `.os-win32` (class set by the preload). The header holds only brand + `Chat | Terminal` switch + ⋯; folder, permission mode and model live as chips in the composer bar (the header was too crowded with the overlay).
- npm 11 doesn't run Electron's download step: the root `postinstall` runs `node node_modules/electron/install.js`.
- `claude.exe` lives in `~/.local/bin`; spawn it directly (`windowsHide`), use `shell:true` only for an npm `.cmd` shim. Kill with `taskkill /T /F`. Copy `process.env` and find the PATH key case-insensitively (`Path`).
- Hook on Windows: no `fcntl` → `msvcrt.locking` (LK_NBLCK loop, 10 s cap), retry `os.replace` on PermissionError, read stdin as UTF-8 bytes, open every JSON with `encoding="utf-8"`. `install-hooks.py` writes `"C:/…/python.exe" "C:/Users/<you>/.claude-pet/sassy-hook.py"` (quoted, forward slashes: works in Git Bash and cmd). `app` = `win:WindowsTerminal|Code|Claude`, focused with PowerShell `AppActivate(pid)`.
- Windows toasts for the dream hub: `%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db` (read-only `node:sqlite`, `Notification` join `NotificationHandler`, `Type='toast'`, XML `<text>` payload). `ArrivalTime` is a FILETIME: call **`stmt.setReadBigInts(true)`** or the query throws.
- Screenshots on Windows: `ms-screenclip:` overlay, then poll the clipboard for a new image. Latest screenshot: `Pictures\Screenshots` (and OneDrive). Devanagari hover cloud falls back to **Nirmala UI**.
- Testing gotchas: GDI `CopyFromScreen` misses Electron's transparent windows; capture with Electron `desktopCapturer`. This Git Bash's `echo`/heredocs collapse `\\`, so drive hook tests from Python. `electron electron/snap.js <page?query> out.png w h` replaces `snap.swift`.

## The claude CLI host protocol (verified on CLI 2.1.340)

Launch one long-lived process per chat:
```
claude -p --input-format stream-json --output-format stream-json --verbose \
  --include-partial-messages --permission-prompts host --permission-prompt-tool stdio \
  [--permission-mode acceptEdits|plan|auto|bypassPermissions] [--model X] [--resume <sid>]
```
**Both** `--permission-prompts host` and `--permission-prompt-tool stdio` are required. Without the second one, anything that needs approval is silently **denied** (you'll see a `system/permission_denied` event).

You write one JSON object per line to stdin; the CLI writes one per line to stdout.
- First send `{"type":"control_request","request_id":"x","request":{"subtype":"initialize"}}`. The response's `response.response` holds `commands` (all slash commands and skills, for autocomplete), `models` (`value` / `displayName` / `description`), `current_permission_mode`, `account` and more.
- User turn: `{"type":"user","message":{"role":"user","content": "text" | [{type:image,source:{type:base64,media_type,data}},{type:text,text}]}}`. Turns sent while busy are queued.
- Slash commands are just user text (`"/context"`). Their output comes back as an `assistant` message with `model:"<synthetic>"`, or as a user string containing `<local-command-stdout>`.
- Approval request (CLI → host): `{"type":"control_request","request_id":R,"request":{"subtype":"can_use_tool","tool_name","display_name","input","description","permission_suggestions":[...],"tool_use_id"}}`.
  - Allow: `{"type":"control_response","response":{"subtype":"success","request_id":R,"response":{"behavior":"allow","updatedInput":<input>[,"updatedPermissions":<suggestions>]}}}`
  - Deny: `..."response":{"behavior":"deny","message":"why / what to do instead"}`
  - **AskUserQuestion** arrives the same way. Answer with allow and `updatedInput = {...input, answers: {"<question text>": "<label(s)>"}}`.
  - **ExitPlanMode**: `input.plan` is markdown. Approve and switch mode with `updatedPermissions:[{type:"setMode",mode:"acceptEdits",destination:"session"}]`.
  - `control_cancel_request` → drop that card.
  - Reply `subtype:"error"` to any other CLI→host control request you don't support, so the CLI doesn't hang.
- Host → CLI controls: `{"subtype":"interrupt"}`, `{"subtype":"set_permission_mode","mode":"default|acceptEdits|plan|auto|bypassPermissions"}`, `{"subtype":"set_model","model":"sonnet|opus|default|..."}`. All three were verified.
- Stream events: `stream_event` → `event.type` is `message_start` (`message.id`), `content_block_start` / `content_block_delta` (`text_delta`, `thinking_delta`) / `content_block_stop`. Then each block arrives again inside an `assistant` event, one block per event with the same `message.id`. **Skip `assistant` text for message ids you already streamed.** Skip events with a `parent_tool_use_id`, which belong to subagents; show their tools nested.
- Tool results arrive as `user` events carrying `tool_result` blocks (`tool_use_id`, `is_error`, `content`).
- `system/init` carries `session_id`. `result` ends a turn: `subtype` (`success` / `error_during_execution`), `is_error`, `duration_ms`, `total_cost_usd`. After an interrupt you get a user text `[Request interrupted by user]`, then a `result` with an error subtype. Treat that as **stopped**, not failed.
- **Continue last chat:** take the newest `~/.claude/projects/<cwd with [^A-Za-z0-9]→->/*.jsonl`, `--resume` it, and replay its user/assistant lines (skip `isMeta` and `isSidechain`) into the UI.

## macOS gotchas (all hit in practice)
- GUI apps don't inherit the shell environment. Run `/bin/zsh -lic "printf MARK; /usr/bin/env -0"`, parse what comes after the marker, add `~/.local/bin` and `/opt/homebrew/bin` to PATH, and strip `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SSE_PORT`, `TERM_PROGRAM`. This brings in the corporate CA bundle and proxies.
- Set `signal(SIGPIPE, SIG_IGN)` and use `try FileHandle.write(contentsOf:)`. The old `write(_:)` raises an ObjC exception and crashes.
- An `LSUIElement` app has no menu bar, so ⌘C/⌘V don't work in a WKWebView unless you set `NSApp.mainMenu` with Edit items.
- WKWebView swallows mouse events. Put a transparent `NSView` on top of the pet for click, drag (`NSEvent.mouseLocation` deltas) and right-click menu, and give it an `NSTrackingArea` for hover.
- Transparent web view: `setValue(false, forKey:"drawsBackground")`. Pet window: borderless `.nonactivatingPanel`, `.floating`, `[.canJoinAllSpaces,.fullScreenAuxiliary,.stationary]`.
- The global hotkey uses Carbon `RegisterEventHotKey`, which needs no Accessibility permission.
- Run `swiftc -swift-version 5` to avoid Swift 6 strict-concurrency errors, and put each `import` on its own line.
- Swift → JS: pass each stdout line as a JSON string literal (`JSONSerialization` of `[line]`, strip the brackets), and queue them until the page posts `ready`.
- Notifications: `osascript -e 'display notification ...'` works without signing or entitlements.

## 3D pet (pet.html, 2026-12-10 edition)
- **Rig:** `root` (bounce/spin/hop) → `torso` (pivot at the hips, so pitch < 0 = sitting) → legs, tail chain (5 segments), `neck` (red collar + swinging barrel) → `head` (ears, eyes, eyelids, jaw, brows, specs). Toon shading uses `MeshToonMaterial` with a 3-band `DataTexture` ramp; outlines are back-face shells (`M.line`) scaled +0.025.
- **Poses** (`POSES` lie / sphinx / sit / stand) are lerped each frame (`1-exp(-dt*7)`). Leg angles are world-space: the code subtracts torso pitch, and the head cancels it too.
- **Eyes:** the eyeball group rotates to look. The lid is a top hemisphere (r 0.13, bigger than the iris tip) rotating from -1.4 (open) to 1.62 (shut). Hide the eyeball when shut or a speck shows through.
- **Always on:** tail wiggle in every mood (speed/amp from `tailMotion()`), breathing, 3/4 body sway, random blinks, ear flicks, glances, lens glint. ~40 fps cap.
- **Dev touches:** round specs (pushed up by a paw while thinking), laptop with a `</>` sticker for reading/typing.
- **Hover:** a dreamy thought cloud "हाँ जी! मैं हूँ सैसी!" in ITF Devanagari Medium 14px (the most natural of the installed Devanagari fonts; Kohinoor Bold looked boxy, Sangam MN mis-shapes हूँ). It shows in **every** state. The pet window is **190x260**: a 40px band on top, then the 190x220 canvas at top:40. On hover the status shelf slides up into the top band and stays readable, and the cloud takes its old spot just above the head. It must never cover the status message (user asked). Hidden in mini mode.
- **Mini:** the pet window drops to 0.5x while the chat window is shown (`ChatWindow.onShown` on makeKeyAndOrderFront/orderOut, plus windowWillClose / miniaturize → `setPetMini`). It's anchored at the bottom-right, and the bubble is hidden.
- **Snapshots:** rAF and CSS transitions don't tick in offscreen WKWebViews. With `?state=` the page warms up with fixed 25 ms steps (2.5 s + `t`) and disables transitions, so `snap` shows the settled pose.
- The previous SVG cartoon and photo editions live in `~/Work/Sassy/backups/` (`pet-cartoon_*`, `pet-photo_*`).

## Moods (pet.html)
The table below describes the moods. The 3D edition renders them as poses and motion, not SVG parts. Body classes are `state` + `v-<variant>` + `hover` + `yawning`. Use `transform-box: fill-box` on every SVG element. Separate wrapper groups for pose vs. animation (`#arm-r > #leg-r`, `#headwrap > #head`, `#tail-wrap > #tail`) so a transform and an animation can live on the same limb. Fade parts with opacity; don't toggle `display`.

| State / variant | Face | Body |
|---|---|---|
| idle | eyes closed, ear twitch, Zzz | lying, chin on paws. On hover: head lifts, one eye opens |
| working · thinking | eyes up, one eyebrow raised | head tilt, thought dots |
| working · reading | eyes scan side to side | nod |
| working · sniffing | nose twitching | head down |
| working · typing | focused eyebrows, tongue tip | paws tap, tail wags |
| working · tired (task running ≥ 60 s) | heavy eyelids | slow bob, plus yawns |
| waiting | big pupils and extra highlights, worried eyebrows | ears up, paw waving, bounce, red clock |
| done | happy squint, open smile | paws-up jump, hearts, green tick |
| error | droopy eyelids, sad eyebrows, frown, tear | ears flat, tail tucked |
| stopped | wide eyes, "o" mouth | hop backwards, "!" badge, 3 s |

The variant comes from the activity text (`variantFor`: Reading → reading, Sniffing/Fetching → sniffing, Thinking → thinking, anything else → typing).

**Priority across sessions:** waiting > error > working > done = stopped > idle. Ties go to the most recent. Every finished task gets a **3 s celebration override** unless a session is waiting. The bubble shows "(+N)" for other busy sessions.

## Sounds (synthesized, original: no downloaded samples)
`enum Woof` is a harmonic oscillator with a pitch contour, two Gaussian "formant" weights, vibrato, a breath-noise burst and a light echo, written to a 16-bit WAV. It's regenerated at every launch, so tuning changes apply right away.
- `makeWav`: happy "arf arf yip", on every finished task.
- `makeWhimperWav`: falling whine, sob, sigh, when a task fails or the process crashes. Not on interrupt, and not when a single tool errors.
- `makeYawnWav`: yawn, "mm", squeak, at 60 s of work and then every 180 s, at most 3 times per task, and not while waiting.

User overrides: `~/.claude-pet/{done,fail,long}.{wav,mp3,m4a,aiff,caf}`. At most one sound every 2 s. There's a mute toggle in the right-click menu. You can't hear audio, so **play the sound with `afplay` and ask the user** how it sounds.

## Hooks (terminal / Claude.app sessions)
Events: UserPromptSubmit, PreToolUse(`*`), PostToolUse(`*`), Notification (permission prompt → waiting; ignore `idle_prompt` / `auth_success`), Stop → done, StopFailure → error, SessionEnd → delete the file. The hook records `app` = `__CFBundleIdentifier`, so a click on a waiting session can activate that app. It also keeps `since` across working and waiting events, for the long-task timer. It always exits 0. Hook changes apply to sessions that are already running.

### Terminal mirror (added 2026-12-09)
Goal: the user can leave the terminal alone. All of the following is verified live.
- **Feed.** Each session file also holds `log` (the last 40 entries: `prompt`, `tool` {name, input, status run/ok/err, result}, `ask`, `answer`, `note`), plus `prompt`, `reply` and `pending`. Writes go through `fcntl.flock` on `<sid>.json.lock`. `reply` comes from Stop's **`last_assistant_message`**, with a transcript tail as fallback. Sassy's own child gets `SASSY_CHILD=1`, so its records carry `own: true` and are skipped.
- **Approve from Sassy.** The `PermissionRequest` hook has matcher `*` and **timeout 600**. The hook adds `{id:"p<ms>", tool_name, tool_input, suggestions}` to `pending` and polls `~/.claude-pet/answers/<sid>.<pid>.json` for up to 570 s. It waits only while `~/.claude-pet/alive` is under 5 s old (Sassy touches it every second).
  - The answer `{behavior: allow|deny|terminal, updatedPermissions?, updatedInput?, message?}` becomes `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{...}}}`.
  - `terminal`, a timeout, or Sassy not running → exit 0 silently → the normal terminal dialog appears (verified).
  - **AskUserQuestion and ExitPlanMode also arrive through PermissionRequest in interactive sessions** (verified). Answer them with allow + `updatedInput = {...input, answers}`. Headless `claude -p` has no AskUserQuestion tool.
- **Panel.** The chat header has a 🖥 Terminal button. It shows one tab per session; the tabs **wrap in rows at the top** (the user asked for this), and their order stays stable. Each tab has permission, question and plan cards, the feed, "Claude replied", **Continue in Sassy** (`extContinue` → `--resume <sid>` in that cwd, with replay; hidden while the session is busy) and Go to app. Clicking the pet while an external session is the top status opens its tab.
- **Reply from Sassy (2026-12-11).** Each terminal tab has a "↩ Reply from Sassy" toggle and a reply box. Flags: `~/.claude-pet/replyhold/<sid>` (this session) or `replyhold/dir-<cwd with [^A-Za-z0-9]→->` ("Always for <folder>": every session there, survives restarts; same encoding in `dir_flag()` and `replyHoldDirFlag()`, per Unicode scalar). Swift `extHold {sid | scope:"dir",cwd, on}`; pushed to the page as `hold` / `holdDir`. On **Stop** with either flag and Sassy alive, the hook sets `awaiting_reply` **and state `waiting`, text "Woof! Reply to <folder>"** (pet bubble + worried pose + click opens the tab), then polls `replies/<sid>.json` (Swift `extReply`) for up to 570 s and prints `{"decision":"block","reason":<reply>}`, so Claude continues **in the same terminal session**. Flag off / Sassy quits / timeout → released (~0.6 s, verified) and state goes back to done. Stop timeout is **600** in settings.json. While held, the terminal prompt is paused (the user chose this over keystroke injection). SessionEnd removes the session flag and reply file, not the folder flag.
  - **Attachments** (`extAttach kind: files|shot|latest`): 📎 NSOpenPanel (multi, files+folders); 📸 `screencapture -i -x` into `~/.claude-pet/attachments/sassy-shot-*.png` (chat window steps aside; kept 7 days; needs Screen Recording permission); 🕘 newest `Screenshot*`/`Screen Shot*`/`CleanShot*` image in `com.apple.screencapture location` (fallback ~/Desktop) or a Sassy shot. Sent as absolute paths appended to the reply ("Attached from Sassy (read each with the Read tool): - /path"); chips with NSImage thumbnails (`extAttached`). Verified live: Claude Read the image and answered. Files outside the project trigger a Read permission prompt, which lands as a Sassy card.
  - **Testing gotcha:** a test that dies before removing a `dir-` flag will hold the next session in that folder on its first turn. Never delete `replyhold/*` files you didn't create: they're the user's toggles.
- **Interactive testing without the user's terminal:** drive `claude --permission-mode default "<prompt>"` through a Python `pty.fork()` at 160x50. The trust dialog defaults to *No*, so send `ESC[B` and then `\r`. The user's default mode is auto, which means no prompts unless you pass `--permission-mode default`.

## Testing
- **End-to-end:** `open -n <app> --args --selftest <dir> "<prompt needing a Write>" <report.txt>`. The chat auto-sends the prompt, auto-clicks Allow, and writes `PERM_CARD_SEEN=true` plus the transcript to the report. Check that the file got written.
- **Moods:** build a grid of iframes pointing at `pet.html?state=working&v=reading&hover=1&yawn=1`, then `swiftc snap.swift` and `./snap grid.html out.png 0.7` to look at every pose at once.
- **Live:** write fake `~/.claude-pet/sessions/<id>.json` files (`state`, `text`, `ts`, `since`), then `screencapture -x -R<x>,<y>,210,230` at the pet window position, which you get from `osascript ... position of window 1`. Remember the user may have dragged the pet away from the corner.

## Dream hub (2026-12-10): Sassy manages every notification
- `src/hub.swift` (`NotificationHub`, polled every 3 s from `hubTick()`) collects, read-only and local: **macOS Notification Center** (`~/Library/Group Containers/group.com.apple.usernoted/db2/db`, sqlite `record` join `app`, `data` is a bplist with `req.titl/subt/body`, `delivered_date` is Mac-epoch; needs **Full Disk Access**, or the hub shows an "Open settings" card), **Tableau tracker** status files (`~/.config/tableau-empty-extract/status_*.json`, last 24 h; id includes the state, so finishing is a new unread item), and **Claude sessions** (waiting / done / error). It skips Sassy's own and Script Editor notifications. Dismissed ids live in `~/.claude-pet/dismissed.json`.
- While running, Sassy **closes the toolkit's ProgressPanel card** (`~/.config/tableau-empty-extract/bin/ProgressPanel`). The toolkit is NOT modified (user's rule: device-only change). A newly started refresh auto-opens the dream.
- **UI:** collapsed = breathing lavender aura with orbiting sparkles around her, plus a purple count badge (left rim). Clicking the badge opens a 380x430 window holding a big dream circle with cards (Tableau stage bars + live real elapsed time, no %; app icon/name/title/body; Claude chip). ✕ dismisses, Clear all keeps running refreshes. Clicking Sassy closes it. Opening the chat (mini mode) closes the hub.
- **Geometry:** the pet box (190x260) stays fixed on screen; the window grows around it, clamped to the screen. The page gets `pet.layout(open, left, top)`, and `savePetPos` stores the pet box origin. **Clicks:** the page posts `{cmd:'hit', rects}` and `DragView.hitTest` returns nil inside them, so the WKWebView gets card clicks and scrolls.
- **Preview:** `pet.html?items=1&hub=1` (demo items). Preview mode disables transitions and animation names.
- build.sh compiles `src/main.swift src/hub.swift -lsqlite3`.
