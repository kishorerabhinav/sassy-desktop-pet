# Sassy 🐶: a desktop pet that is also Claude Code

Sassy is a 3D toon Saint Bernard who lives on your desktop and reacts to what Claude Code is doing: working, needs your approval, done or failed. Click her (or press **Ctrl+Alt+Space**, **⌃⌥Space** on a Mac) to open a chat that runs a **real Claude Code session**, with the same skills, MCP servers, CLAUDE.md, memory and slash commands as your terminal.

Two hosts share the same pages (`web/`) and hook (`hooks/`):

| Host | Platforms | Build |
|---|---|---|
| **Electron** (`electron/`) | Windows, macOS, Linux | `npm install` then `npm start` |
| Native Swift (`src/`, `build.sh`) | macOS only | `./build.sh` (Command Line Tools, no Xcode) |

## Quick start (Windows or macOS)

Requirements: [Claude Code](https://docs.claude.com/en/docs/claude-code) signed in (`claude` on PATH or in `~/.local/bin`), and Node.js 20 or newer. Python 3 is only needed for terminal-session tracking (optional).

```bash
git clone https://github.com/kishorerabhinav/sassy-desktop-pet.git Sassy
cd Sassy
npm install        # also downloads the Electron runtime
npm start          # Sassy appears at the bottom-right of your screen
```

Make an installer for other people:

```bash
npm run dist:win   # dist/Sassy Setup 1.0.0.exe   (per-user, no admin needed)
npm run dist:mac   # dist/Sassy-1.0.0.dmg         (run on a Mac)
```

## Using Sassy

- **Click** the pet: open or hide the chat. **Drag** her anywhere; she remembers the spot.
- **Right-click** the pet: new chat, continue the last chat in this folder, choose a folder, size, sounds, notifications, **Start with Windows** / **Open at Login**, and **Track Terminal Sessions…**.
- **Chat window**: the `Chat | Terminal` switch is in the header. The composer holds the folder, the permission mode (Ask first, Accept edits, Plan, Auto, Bypass) and the model. Type `/` for commands and skills. Paste or drop images. Esc stops Claude.
- **Approvals**: tool permission requests, AskUserQuestion and plan reviews appear as cards in the chat.
- **Continue in Terminal** (⋯ menu) opens the same conversation in Windows Terminal (or cmd) / Terminal.app. Send another message in Sassy and she picks it back up.

### Sassy, your buddy who's always there for you

- **☀ Plan my day.** Right-click the pet, or open ⋯ in the chat. Sassy reads your email, Slack/Teams threads and calendar through the connectors your Claude Code already has, **read-only**. Then she drafts today's plan: meetings to prep for, emails that need a reply (with one-line drafts), threads waiting on you, top 3 priorities and a time-blocked schedule. Tick **Plan My Day Every Weekday at 8:30** to get it in the background with a notification. Connect Gmail / Outlook, Google Calendar and Slack at **claude.ai → Settings → Connectors**; they appear in Claude Code automatically. Plans are saved in `~/.claude-pet/briefs/`.
- **Safety rules.** Sassy answers routine permission prompts for you, in her chat and in your terminal sessions, using `~/.claude-pet/rules.json`. Rules use Claude Code's style: `Bash(npm test*)`, `Read({project}/*)`, `mcp__server__*`. **Deny** beats **ask** beats **allow**; anything unmatched still shows a card. Questions and plan reviews always come to you, and an allow rule never covers chained commands (`&&`, `;`, `|`, `$( )`). Every automatic decision goes to `~/.claude-pet/decisions.jsonl`; see them under ⋯ → Safety rules.
- **Quick answers from any app.** **Ctrl+Alt+Y** allows the oldest waiting prompt, **Ctrl+Alt+N** denies it. Questions and plans open the chat instead.
- **She won't let you forget.** A prompt waiting over a minute gets a woof and a nudge; after 3 minutes, another notification.
- **Drop anything on her.** Drag files, folders or links onto the pet and they go into the chat as context.
- **Usage digest.** Tasks finished, success rate, Claude time, cost of Sassy chats, and prompts she answered for you, today and over 7 days.

### Play with her
- **She watches you.** While she's awake, her eyes and head follow your cursor around the screen.
- **Pet her.** Rub the mouse back and forth over her: she leans in, squints happily, wags and shows hearts.
- **Pick her up.** While you drag her she dangles and paddles; put her down for a little bounce. Shake her hard and she gets dizzy, with stars.
- **She has a life.** Left alone she chases her tail, does a play-bow stretch or looks around (mostly stretches in the morning). From 22:00 to 06:00 she just sleeps.
- **Streak party.** Three tasks done within 20 minutes earns confetti.
- **Her dream circle** (the purple badge) closes with ✕, Esc, by moving the mouse away, after 30 s, or when you open a card.
- **Reply from Sassy any time.** Type your reply while Claude is still working; she queues it and hands it over the moment the turn ends.

### Moods

| State | Pose |
|---|---|
| idle | asleep, chin on paws, Zzz (hover: she wakes and dreams "हाँ जी! मैं हूँ सैसी!") |
| working | thinking, reading (laptop), sniffing, typing; tired with yawns after 60 s |
| waiting | paw waving, red clock: Claude needs you |
| done | jump, hearts, green tick, happy "arf arf yip" |
| error | ears flat, tear, sad whimper |
| stopped | hop back, "!" |

**Sounds.** Five synthesized puppy sounds (no samples), each for one moment: **happy woof** (task done), **double yip** (Claude needs you: approvals, questions, plans, and again if you leave it waiting), **sad whimper** (failed), **sleepy yawn** (long task) and **hello** (your day plan is ready). Right-click the pet, then **Sounds** for volume (Soft / Normal / Loud), an on/off switch per event, quiet hours (22:00–08:00) and previews. While Sassy plays a sound, her notification stays silent, so you never hear two at once. To use your own, drop `done`, `alert`, `fail`, `long` or `hello` as `.wav/.mp3/.m4a/.ogg` in `~/.claude-pet/`.

## Terminal session tracking (optional)

With hooks installed, Sassy mirrors every Claude Code session you run in a terminal, VS Code or the Claude app: a live feed, the final reply, permission prompts you can answer from Sassy, and **Reply from Sassy** (the terminal waits for your reply in Sassy).

The hooks change your global `~/.claude/settings.json`, so look at the diff first:

```bash
npm run hooks:dry          # show the change, touch nothing
npm run hooks:install      # back up settings.json, then add Sassy's hooks (existing hooks are kept)
npm run hooks:uninstall    # remove them again
```

or right-click the pet, then **Track Terminal Sessions…** (it shows the same diff and asks first). Restart open Claude sessions afterwards.

## Notification dream

Sassy also collects what wants your attention in a dream circle (the purple badge by her side): Claude sessions waiting or finished, Tableau extract refresh trackers (`~/.config/tableau-empty-extract/status_*.json`), and recent **Windows toasts** (read-only from the local notification database). The native Mac build reads macOS Notification Center instead (needs Full Disk Access).

## Files and data

| Path | What |
|---|---|
| `electron/main.js` | Electron host: windows, `claude` stream-json session, approvals, status, hub, sounds, hotkey |
| `electron/preload.js` | Provides `window.webkit.messageHandlers.bridge` so the pages run unchanged in both hosts |
| `electron/hub.js`, `electron/woof.js` | Notification hub; puppy-sound synthesizer |
| `electron/snap.js` | Renders a page offscreen to PNG (mood previews) |
| `web/pet.html`, `web/chat.html` | The pet (three.js, vendored) and the chat UI |
| `hooks/sassy-hook.py`, `hooks/install-hooks.py` | Terminal-session hook and its installer (Windows + macOS) |
| `~/.claude-pet/` | Session status files, answers, replies, sounds, attachments |
| `%APPDATA%\Sassy\settings.json` (Windows), `~/Library/Application Support/Sassy` (Mac) | Folder, mode, model, size, pet position |

## Testing

```bash
# End to end: a real Claude session writes a file; the approval card is auto-allowed; a report is written
npx electron . --selftest <empty dir> "Use the Write tool to create hello.txt containing woof" <report.txt>

# Look at a mood without running the app
npx electron electron/snap.js "web/pet.html?state=waiting&text=Woof!" waiting.png 190 260
```

## Troubleshooting

- **"Couldn't find the claude CLI"**: install Claude Code and check `claude --version` works in a new terminal.
- **Hotkey does nothing**: another app owns Ctrl+Alt+Space; Sassy logs a warning at start.
- **No toasts from Sassy on Windows**: allow notifications for Sassy (or Electron in dev) in Settings, System, Notifications.
- **Screenshot button (Windows)**: it opens the Snipping overlay. Pick a region and Sassy attaches what lands on the clipboard.

Three.js r128 is vendored under its MIT license.
