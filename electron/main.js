// Sassy: a Saint Bernard desktop pet that is also a full Claude Code chat. Cross-platform Electron host
// (Windows + macOS + Linux), a port of src/main.swift. It runs the installed `claude` CLI over its stream-json
// protocol, so the chat has the same skills, MCP servers, CLAUDE.md and memory as the terminal.
// The pages (web/pet.html, web/chat.html) and the hook (hooks/sassy-hook.py) are shared with the native Mac build.
'use strict';
const { app, BrowserWindow, ipcMain, Menu, screen, globalShortcut, Notification, dialog, shell, nativeImage, clipboard } = require('electron');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Woof = require('./woof');
const Rules = require('./rules');
const Buddy = require('./buddy');
const { NotificationHub } = require('./hub');

const IS_WIN = process.platform === 'win32', IS_MAC = process.platform === 'darwin';
const APP_ID = 'com.abkr.sassy-pet';
const HOTKEY = 'Control+Alt+Space';
const APP_ICON = path.join(__dirname, IS_WIN ? 'icon.ico' : 'icon.png').replace('app.asar', 'app.asar.unpacked');
const HOTKEY_LABEL = IS_MAC ? '⌃⌥Space' : 'Ctrl+Alt+Space';
const HOME = os.homedir();
const ROOT = path.join(HOME, '.claude-pet');
const STATUS_DIR = path.join(ROOT, 'sessions');
const ANSWERS_DIR = path.join(ROOT, 'answers');
const ALIVE = path.join(ROOT, 'alive');
const HOLD_DIR = path.join(ROOT, 'replyhold');
const REPLIES_DIR = path.join(ROOT, 'replies');
const ATTACH_DIR = path.join(ROOT, 'attachments');
const WEB = path.join(__dirname, '..', 'web');
const HOOKS_SRC = path.join(__dirname, '..', 'hooks').replace('app.asar', 'app.asar.unpacked');
const SID_RE = /^[A-Za-z0-9-]+$/;
const PET_W = 190, PET_H = 260, HUB_W = 380, HUB_H = 430;

const mkdirp = d => { try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} };
const readJSON = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };
const listDir = d => { try { return fs.readdirSync(d); } catch (e) { return []; } };
const exists = p => { try { fs.accessSync(p); return true; } catch (e) { return false; } };
const jsLit = s => JSON.stringify(String(s));
const basename = p => path.basename(String(p || '').replace(/[\\/]+$/, '')) || String(p || '');
const nowS = () => Date.now() / 1000;
/** Folder-wide "Reply from Sassy" flag; must match dir_flag() in sassy-hook.py (per Unicode code point). */
const replyHoldDirFlag = cwd => path.join(HOLD_DIR, 'dir-' + Array.from(cwd, c => /[A-Za-z0-9]/.test(c) ? c : '-').join(''));
function writeAtomic(final, data) {
  const tmp = final + '.tmp';
  fs.writeFileSync(tmp, data);
  try { fs.rmSync(final, { force: true }); } catch (e) {}
  fs.renameSync(tmp, final);
}

// ---------- settings (UserDefaults in the Swift build) ----------
const SETTINGS_PATH = path.join(app.getPath('userData'), 'settings.json');
const S = Object.assign({ cwd: HOME, mode: 'auto', model: null, scale: 1, muted: false, woofOff: false, pinned: false }, readJSON(SETTINGS_PATH) || {});
let saveTimer = null;
const save = () => { if (selftest) return; clearTimeout(saveTimer); saveTimer = setTimeout(() => { mkdirp(path.dirname(SETTINGS_PATH)); try { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(S, null, 1)); } catch (e) {} }, 200); };

// ---------- environment the CLI runs in ----------
// GUI apps on macOS don't inherit ~/.zshrc (PATH, CA bundle, proxies): read the login shell's env. Windows apps get
// the user environment already; just make sure ~/.local/bin (where the native installer puts claude.exe) is on PATH.
const ShellEnv = {
  env: null, waiters: [],
  load() {
    const base = Object.assign({}, process.env);
    const finish = e => {
      for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'TERM_PROGRAM', 'TERM_SESSION_ID',
        'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'SASSY_CHILD', 'WT_SESSION']) delete e[k];
      const pk = Object.keys(e).find(k => k.toUpperCase() === 'PATH') || 'PATH';
      const sep = IS_WIN ? ';' : ':';
      const parts = String(e[pk] || '').split(sep).filter(Boolean);
      const extra = IS_WIN
        ? [path.join(HOME, '.local', 'bin'), path.join(process.env.APPDATA || '', 'npm')]
        : [path.join(HOME, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
      for (const x of extra) if (x && !parts.some(p => p.toLowerCase() === x.toLowerCase())) parts.push(x);
      e[pk] = parts.join(sep);
      if (IS_MAC) e.__CFBundleIdentifier = APP_ID;
      this.env = e;
      const w = this.waiters; this.waiters = []; w.forEach(f => f());
    };
    if (IS_WIN) return finish(base);
    const sh = process.env.SHELL || (IS_MAC ? '/bin/zsh' : '/bin/bash');
    execFile(sh, ['-lic', "printf '__SASSY_ENV__'; /usr/bin/env -0"], { timeout: 10000, maxBuffer: 8 << 20 }, (err, out) => {
      const e = Object.assign({}, base);
      const i = String(out || '').indexOf('__SASSY_ENV__');
      if (i >= 0) for (const item of out.slice(i + 13).split('\0')) { const eq = item.indexOf('='); if (eq > 0) e[item.slice(0, eq)] = item.slice(eq + 1); }
      finish(e);
    });
  },
  whenReady(f) { if (this.env) f(); else this.waiters.push(f); },
  which(name) {
    const e = this.env || process.env;
    const pk = Object.keys(e).find(k => k.toUpperCase() === 'PATH') || 'PATH';
    const exts = IS_WIN ? ['.exe', '.cmd', '.bat', ''] : [''];
    const dirs = String(e[pk] || '').split(IS_WIN ? ';' : ':').filter(Boolean);
    dirs.push(path.join(HOME, '.local', 'bin'));
    for (const d of dirs) for (const x of exts) {
      const p = path.join(d.replace(/^"|"$/g, ''), name + x);
      try { if (fs.statSync(p).isFile()) return p; } catch (er) {}
    }
    return null;
  },
};

// ---------- one `claude -p` stream-json process ----------
class ClaudeSession {
  constructor() { this.proc = null; this.gen = 0; this.counter = 0; this.onLine = null; this.onExit = null; }
  get isRunning() { return !!this.proc; }
  start(claude, cwd, extra, env) {
    this.stop();
    const myGen = ++this.gen;
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio', ...extra];
    const viaShell = IS_WIN && /\.(cmd|bat)$/i.test(claude);   // npm-installed shim
    const p = spawn(viaShell ? `"${claude}"` : claude, args, { cwd, env, windowsHide: true, shell: viaShell });
    let buf = '', errTail = '', stopping = false;
    this._stopping = () => { stopping = true; };
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    p.stdout.on('data', d => {
      if (myGen !== this.gen) return;
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, ''); buf = buf.slice(nl + 1);
        if (!line) continue;
        let obj; try { obj = JSON.parse(line); } catch (e) { continue; }
        this.onLine && this.onLine(line, obj);
      }
    });
    p.stderr.on('data', d => { errTail = (errTail + d).slice(-6000); });
    p.stdin.on('error', () => {});
    const done = code => setTimeout(() => {
      if (myGen !== this.gen) return;
      this.proc = null;
      this.onExit && this.onExit(code == null ? -1 : code, errTail, stopping);
    }, 300);
    p.on('error', e => { errTail += '\n' + e.message; done(-1); });
    p.on('exit', code => done(code));
    this.proc = p;
  }
  write(obj) {
    if (!this.proc || !this.proc.stdin.writable) return false;
    try { this.proc.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch (e) { return false; }
  }
  sendUser(content) { this.write({ type: 'user', message: { role: 'user', content } }); }
  control(request) { const id = 'sassy-' + (++this.counter); this.write({ type: 'control_request', request_id: id, request }); return id; }
  respond(rid, response) { this.write({ type: 'control_response', response: { subtype: 'success', request_id: rid, response } }); }
  respondError(rid, msg) { this.write({ type: 'control_response', response: { subtype: 'error', request_id: rid, error: msg } }); }
  stop() {
    const p = this.proc; if (!p) return;
    this._stopping && this._stopping();
    try { p.stdin.end(); } catch (e) {}
    try {
      if (IS_WIN) execFile('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }, () => {});
      else p.kill();
    } catch (e) {}
    this.proc = null;
    this.gen++;
  }
}

function describeTool(name, input) {
  input = input || {};
  const b = k => basename(input[k] || '');
  switch (name) {
    case 'Bash': { const c = String(input.command || '').split('\n')[0]; return 'Running: ' + (c.length > 30 ? c.slice(0, 30) + '…' : c); }
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return 'Editing ' + b('file_path');
    case 'Write': return 'Writing ' + b('file_path');
    case 'Read': return 'Reading ' + b('file_path');
    case 'Grep': case 'Glob': return 'Sniffing around…';
    case 'WebFetch': case 'WebSearch': return 'Fetching from the web';
    case 'Task': case 'Agent': return 'Sending a helper pup';
    case 'TodoWrite': return 'Updating the to-do list';
    case 'Skill': return 'Using skill ' + (input.skill || '');
    default:
      if (name.startsWith('mcp__')) { const parts = name.split('_').filter(Boolean); return 'Using ' + (parts[1] || name); }
      return 'Using ' + name;
  }
}

// ---------- state ----------
let petWin, chatWin, quitting = false;
const session = new ClaudeSession();
const hub = new NotificationHub({ skipApps: [APP_ID, 'electron.app.sassy', 'electron.exe', 'Sassy.exe'] });
let chatReady = false, pendingJS = [], sessionId = null, resumeNext = null, interrupted = false;
let ownState = 'idle', ownText = '', ownTS = nowS(), shownKey = '', resetWork = null;
const notifiedWaiting = new Set(), woofedKeys = new Set(), hubSeen = new Set();
let selftest = null, sessionsShown = false, lastSessionsPush = '';
let petMini = false, hubOpen = false, hubKey = '', hubFirstTick = true;
let petBox = null;                 // pet box (190x260 * scale) top-left on screen; the window grows around it for the hub
let ownWorkStart = null, celebrateUntil = 0, celebrateText = '', lastWoof = 0;
const yawnCounts = {};
const PRIO = { waiting: 4, error: 3, working: 2, done: 1, stopped: 1, idle: 0 };
const effScale = () => (petMini ? S.scale * 0.5 : S.scale);

const petJS = code => { if (petWin && !petWin.isDestroyed()) petWin.webContents.executeJavaScript(code).catch(() => {}); };
function js(code) {
  if (chatReady && chatWin && !chatWin.isDestroyed()) chatWin.webContents.executeJavaScript(code).catch(() => {});
  else pendingJS.push(code);
}
const toChat = obj => js(`sassy.recv(${jsLit(JSON.stringify(obj))})`);
const note = (text, level = 'info') => toChat({ type: 'sassy', kind: 'note', text, level });

function hooksInstalled() {
  try { return fs.readFileSync(path.join(HOME, '.claude', 'settings.json'), 'utf8').includes('sassy-hook.py'); } catch (e) { return false; }
}

function pushMeta(clear = false) {
  const m = { type: 'sassy', kind: 'meta', cwd: S.cwd, folder: basename(S.cwd), home: HOME, mode: S.mode,
    running: session.isRunning, clear, pinned: !!S.pinned, hooks: hooksInstalled(), platform: process.platform, hotkey: HOTKEY_LABEL };
  if (S.model) m.model = S.model;
  if (sessionId) m.sessionId = sessionId;
  if (selftest) m.selftest = selftest.prompt;
  toChat(m);
  if (chatWin) chatWin.setTitle('Sassy — ' + basename(S.cwd));
}

// ---------- pet window ----------
function workAreaFor(pt) { return screen.getDisplayNearestPoint({ x: Math.round(pt.x), y: Math.round(pt.y) }).workArea; }

function buildPet() {
  const s = S.scale, w = Math.round(PET_W * s), h = Math.round(PET_H * s);
  let x = S.petX, y = S.petY;
  const onScreen = typeof x === 'number' && screen.getAllDisplays().some(d => {
    const b = d.bounds; return x > b.x - 40 && x < b.x + b.width && y > b.y - 40 && y < b.y + b.height;
  });
  if (!onScreen) { const wa = screen.getPrimaryDisplay().workArea; x = wa.x + wa.width - w - 24; y = wa.y + wa.height - h - 24; }
  petBox = { x, y };
  petWin = new BrowserWindow({
    x: Math.round(x), y: Math.round(y), width: w, height: h, frame: false, transparent: true, resizable: false, hasShadow: false,
    skipTaskbar: true, alwaysOnTop: true, show: false, focusable: true, fullscreenable: false, maximizable: false, minimizable: false,
    backgroundColor: '#00000000', title: 'Sassy', icon: APP_ICON, type: IS_MAC ? 'panel' : undefined,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' },
  });
  petWin.setAlwaysOnTop(true, IS_WIN ? 'pop-up-menu' : 'floating');
  try { petWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (e) {}
  petWin.loadFile(path.join(WEB, 'pet.html'));
  petWin.once('ready-to-show', () => petWin.showInactive());
  // Windows can drop topmost when another topmost window appears; reassert now and then.
  if (IS_WIN) setInterval(() => { if (petWin && !petWin.isDestroyed()) petWin.setAlwaysOnTop(true, 'pop-up-menu'); }, 15000);
}

function savePetPos() { if (petBox) { S.petX = Math.round(petBox.x); S.petY = Math.round(petBox.y); save(); } }

/** Lays out the pet window. The pet box stays put on screen; with the hub open the window grows around it
 *  (kept on screen) and the page is told where the pet box sits inside it. */
function applyScale(anchorRight = true, oldScale = null) {
  if (!petWin) return;
  const s = effScale();
  if (anchorRight && oldScale != null && oldScale !== s) {         // scale / mini changes keep the bottom-right corner
    petBox.x += PET_W * (oldScale - s);
    petBox.y += PET_H * (oldScale - s);
  }
  let frame = { x: petBox.x, y: petBox.y, width: PET_W * s, height: PET_H * s };
  if (hubOpen) {
    const wa = workAreaFor(petBox);
    let fx = petBox.x - (HUB_W - PET_W) / 2 * s, fy = petBox.y + (PET_H - HUB_H) * s;
    fx = Math.min(Math.max(fx, wa.x), wa.x + wa.width - HUB_W * s);
    fy = Math.min(Math.max(fy, wa.y), wa.y + wa.height - HUB_H * s);
    frame = { x: fx, y: fy, width: HUB_W * s, height: HUB_H * s };
  }
  const r = { x: Math.round(frame.x), y: Math.round(frame.y), width: Math.round(frame.width), height: Math.round(frame.height) };
  petWin.setResizable(true); petWin.setBounds(r); petWin.setResizable(false);
  const left = (petBox.x - frame.x) / s, top = (petBox.y - frame.y) / s;
  petJS(`pet.scale(${s}); window.pet && pet.layout && pet.layout(${hubOpen}, ${left}, ${top})`);
  savePetPos();
}

function setPetMini(on) {
  if (petMini === on || !petWin) return;
  const old = effScale();
  if (on && hubOpen) hubOpen = false;
  petMini = on;
  applyScale(true, old);
  petJS(`window.pet && pet.mini && pet.mini(${on})`);
}

function setHub(open) {
  if (hubOpen === open || !petWin) return;
  if (open && petMini) return;
  hubOpen = open;
  applyScale(false);
}

// drag: the page reports mouse down/up, the main process follows the cursor in between
let drag = null;
function petDown() {
  const c = screen.getCursorScreenPoint();
  drag = { start: c, box: { ...petBox }, win: petWin.getBounds(), moved: false, last: c, lastT: Date.now(), shake: 0 };
  drag.timer = setInterval(() => {
    const p = screen.getCursorScreenPoint(), dx = p.x - drag.start.x, dy = p.y - drag.start.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 3) { drag.moved = true; petJS('window.pet && pet.drag && pet.drag(true)'); }
    // how hard you shake her: fast speed, decaying
    const now2 = Date.now(), v = Math.hypot(p.x - drag.last.x, p.y - drag.last.y) / Math.max(1, now2 - drag.lastT) * 1000;
    drag.shake = Math.max(v, drag.shake * 0.93); drag.last = p; drag.lastT = now2;
    if (drag.moved) {
      petWin.setPosition(Math.round(drag.win.x + dx), Math.round(drag.win.y + dy));
      petBox = { x: drag.box.x + dx, y: drag.box.y + dy };
    }
  }, 12);
}
function petUp() {
  if (!drag) return;
  clearInterval(drag.timer);
  const moved = drag.moved, shake = drag.shake; drag = null;
  if (moved) { savePetPos(); petJS(`window.pet && pet.drag && pet.drag(false, ${Math.round(shake)})`); } else petClicked();
}

function petClicked() {
  if (hubOpen) { setHub(false); return; }
  const top = topStatus();
  if (top && top.id !== 'own' && ['waiting', 'working', 'done', 'error'].includes(top.state)) {
    if (chatWin.isVisible() && chatWin.isFocused() && sessionsShown) { chatWin.hide(); return; }
    showChat();
    js(`sassy.showSessions(true, ${jsLit(top.id)})`);
    return;
  }
  toggleChat();
}

function petMenu() {
  const t = [
    { label: `Open Chat  (${HOTKEY_LABEL})`, click: () => showChat() },
    { label: 'New Chat', click: () => { showChat(); newChat(); } },
    { label: 'Continue Last Chat in Folder', click: () => { showChat(); continueLast(); } },
    { label: `Choose Folder…  (${basename(S.cwd)})`, click: () => { showChat(); pickFolder(); } },
    { type: 'separator' },
    { label: 'Size', submenu: [['Small', 0.75], ['Medium', 1], ['Large', 1.35]].map(([l, v]) => ({
      label: l, type: 'radio', checked: Math.abs(S.scale - v) < 0.01,
      click: () => { const old = effScale(); S.scale = v; save(); applyScale(true, old); } })) },
    { label: S.muted ? 'Turn Notifications On' : 'Mute Notifications', click: () => { S.muted = !S.muted; save(); } },
    soundsMenu(),
    { type: 'separator' },
    { label: '☀ Plan My Day with Sassy', click: () => planDay() },
    exists(Buddy.todayFile()) ? { label: "Show Today's Plan", click: () => showBrief() } : null,
    { label: 'Plan My Day Every Weekday at 8:30', type: 'checkbox', checked: !!S.briefTime,
      click: m => { S.briefTime = m.checked ? '08:30' : null; save(); } },
    { label: 'Usage Digest', click: () => showDigest() },
    { label: 'Safety Rules', submenu: [
      { label: 'Answer routine prompts for me', type: 'checkbox', checked: Rules.load().enabled !== false, click: m => Rules.setEnabled(m.checked) },
      { label: 'Show rules and recent decisions', click: () => showRules() },
      { label: 'Edit rules file…', click: () => { Rules.load(); shell.openPath(Rules.FILE); } }] },
    { label: 'Quick answers: Ctrl+Alt+Y allow · Ctrl+Alt+N deny', enabled: false },
    { type: 'separator' },
    hooksInstalled()
      ? { label: 'Terminal sessions: tracked ✓', enabled: false }
      : { label: 'Track Terminal Sessions…', click: () => setupHooks() },
    { label: IS_MAC ? 'Open at Login' : 'Start with Windows', type: 'checkbox', checked: loginItem(), click: m => loginItem(m.checked) },
    { type: 'separator' },
    { label: 'Quit Sassy', click: () => { quitting = true; app.quit(); } },
  ];
  return Menu.buildFromTemplate(t.filter(Boolean));
}

function loginItem(on) {
  const opts = app.isPackaged ? {} : { path: process.execPath, args: [app.getAppPath()] };
  if (on === undefined) return app.getLoginItemSettings(opts).openAtLogin;
  app.setLoginItemSettings(Object.assign({ openAtLogin: on }, opts));
  return on;
}

// ---------- dream hub ----------
function hubTick() {
  if (!petWin) return;
  const items = hub.collect(sessionId);
  const fresh = items.filter(i => i.kind === 'tableau' && i.state === 'running' && !hubSeen.has(i.id));
  items.forEach(i => hubSeen.add(i.id));
  if (!hubFirstTick && fresh.length && !hubOpen && !petMini) setHub(true);
  hubFirstTick = false;
  const key = JSON.stringify({ i: items.map(i => [i.id, i.phase || '', i.last_poll_epoch || '', i.current || '']), m: hub.macAccess });
  if (key === hubKey) return;
  hubKey = key;
  petJS(`window.pet && pet.hubData && pet.hubData(${jsLit(JSON.stringify({ items, macAccess: hub.macAccess, now: nowS() }))})`);
}

function hubCommand(cmd, body) {
  switch (cmd) {
    case 'hubToggle': setHub(!hubOpen); break;
    case 'hubDismiss': hub.dismiss(body.ids || []); hubKey = ''; hubTick(); break;
    case 'hubOpen': {
      if (body.kind === 'claude' && body.sid) { setHub(false); showChat(); js(`sassy.showSessions(true, ${jsLit(body.sid)})`); }
      else if (body.kind === 'mac' && body.bundle) focusApp(body.bundle);
      hub.dismiss([body.id]); hubKey = ''; hubTick();
      setHub(false);           // opening a card takes you there; the dream gets out of the way
      break;
    }
    case 'openFDA':
      if (IS_MAC) shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles');
      break;
    default: break;     // 'hit': the preload already knows which elements the page handles itself
  }
}

// ---------- chat window ----------
function buildChat() {
  const b = S.chatBounds;
  const pb = petWin.getBounds(), wa = workAreaFor(pb);
  const W0 = IS_MAC ? 480 : 600;      // room for the window controls next to the header buttons
  let x = pb.x - W0 - 8; if (x < wa.x) x = Math.min(pb.x + pb.width + 8, wa.x + wa.width - W0);
  const h = Math.min(680, wa.height);
  const okBounds = b && screen.getAllDisplays().some(d => b.x >= d.bounds.x - 50 && b.x < d.bounds.x + d.bounds.width && b.y >= d.bounds.y - 50 && b.y < d.bounds.y + d.bounds.height);
  chatWin = new BrowserWindow(Object.assign({
    width: W0, height: h, x: Math.round(x), y: Math.round(Math.max(wa.y, pb.y + pb.height - h)),
  }, okBounds ? b : {}, {
    minWidth: IS_MAC ? 360 : 470, minHeight: 420, show: false, title: 'Sassy', backgroundColor: '#FBF8F4',
    icon: APP_ICON, alwaysOnTop: !!S.pinned,
    titleBarStyle: 'hidden',
    titleBarOverlay: IS_MAC ? undefined : { color: '#FBF8F4', symbolColor: '#2A2420', height: 52 },
    trafficLightPosition: IS_MAC ? { x: 16, y: 18 } : undefined,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), spellcheck: true },
  }));
  chatWin.setMenuBarVisibility(false);
  // Windows groups taskbar buttons by app id; in a dev run that's electron.exe and its icon. Give the chat
  // window Sassy's own id and icon so the taskbar shows Sassy.
  if (IS_WIN) chatWin.setAppDetails({ appId: APP_ID, appIconPath: APP_ICON, appIconIndex: 0, relaunchDisplayName: 'Sassy' });
  chatWin.loadFile(path.join(WEB, 'chat.html'));
  // never navigate away from the chat; links open in the browser
  chatWin.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  chatWin.webContents.on('will-navigate', (e, url) => { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); });
  const keepBounds = () => { if (!chatWin.isMinimized() && !chatWin.isMaximized()) { S.chatBounds = chatWin.getBounds(); save(); } };
  chatWin.on('resize', keepBounds); chatWin.on('move', keepBounds);
  chatWin.on('close', e => { if (!quitting) { e.preventDefault(); chatWin.hide(); } });
  chatWin.on('show', () => setPetMini(true));
  chatWin.on('hide', () => setPetMini(false));
  chatWin.on('minimize', () => setPetMini(false));
  chatWin.on('restore', () => setPetMini(true));
  chatWin.on('focus', () => { if (ownState === 'done') setOwn('idle', ''); });
}

function showChat() {
  if (chatWin.isMinimized()) chatWin.restore();
  chatWin.show();
  chatWin.focus();
  if (IS_MAC) app.focus({ steal: true });
  setPetMini(true);
  js('window.sassy && sassy.focus()');
}
function toggleChat() { if (chatWin.isVisible() && chatWin.isFocused()) chatWin.hide(); else showChat(); }

// ---------- bridge ----------
ipcMain.on('bridge', (e, page, body) => {
  if (!body || typeof body.cmd !== 'string') return;
  if (page === 'pet') {
    if (!petWin || e.sender !== petWin.webContents) return;
    switch (body.cmd) {
      case 'ready':
        shownKey = ''; hubKey = '';
        petJS(`pet.mini && pet.mini(${petMini})`);
        applyScale(false); refreshPet(); hubTick();
        break;
      case '_down': petDown(); break;
      case '_up': petUp(); break;
      case '_menu': petMenu().popup({ window: petWin }); break;
      case '_drop': onDrop(Array.isArray(body.paths) ? body.paths.map(String) : [], Array.isArray(body.urls) ? body.urls.map(String) : []); break;
      case '_hover': petJS(`window.pet && pet.hover(${!!body.on})`); break;
      default: hubCommand(body.cmd, body);
    }
    return;
  }
  if (!chatWin || e.sender !== chatWin.webContents) return;
  chatCommand(body.cmd, body);
});

function chatCommand(cmd, body) {
  switch (cmd) {
    case 'ready': {
      chatReady = true;
      const q = pendingJS; pendingJS = [];
      q.forEach(c => chatWin.webContents.executeJavaScript(c).catch(() => {}));
      pushMeta();
      break;
    }
    case 'send': {
      const text = body.text || '';
      let content = text;
      if (Array.isArray(body.images) && body.images.length) {
        content = body.images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.media_type || 'image/png', data: i.data || '' } }));
        if (text) content.push({ type: 'text', text });
      }
      interrupted = false;
      setOwn('working', 'Thinking…');
      ensureSession(() => session.sendUser(content));
      break;
    }
    case 'permission': {
      if (!body.requestId) return;
      let resp;
      if (body.allow === true) {
        resp = { behavior: 'allow', updatedInput: body.updatedInput || {} };
        if (Array.isArray(body.updatedPermissions) && body.updatedPermissions.length) resp.updatedPermissions = body.updatedPermissions;
      } else {
        resp = { behavior: 'deny', message: body.message || "The user denied this. Don't do it; ask what they want instead." };
      }
      session.respond(body.requestId, resp);
      ownPending.delete(body.requestId);
      setOwn('working', 'On it…');
      break;
    }
    case 'planDay': planDay(); break;
    case 'digest': showDigest(); break;
    case 'openRules': showRules(); break;
    case 'interrupt': interrupted = true; if (session.isRunning) session.control({ subtype: 'interrupt' }); break;
    case 'setMode':
      S.mode = body.value || 'default'; save();
      if (session.isRunning) session.control({ subtype: 'set_permission_mode', mode: S.mode });
      break;
    case 'setModel': {
      const v = body.value || '';
      S.model = v || null; save();
      if (session.isRunning) session.control({ subtype: 'set_model', model: v || 'default' });
      break;
    }
    case 'newChat': newChat(); break;
    case 'continueLast': continueLast(); break;
    case 'pickFolder': pickFolder(); break;
    case 'openTerminal': openInTerminal(); break;
    case 'togglePin': S.pinned = !S.pinned; save(); chatWin.setAlwaysOnTop(S.pinned); pushMeta(); break;
    case 'openURL': if (/^(https?|mailto):/i.test(body.url || '')) shell.openExternal(body.url); break;
    case 'revealPath': if (body.path) shell.showItemInFolder(body.path); break;
    case 'sessionsShown': sessionsShown = body.on === true; break;
    case 'extContinue':
      if (SID_RE.test(body.sid || '') && body.cwd && exists(body.cwd)) continueSession(body.sid, body.cwd);
      break;
    case 'extFocus': focusApp(body.app); break;
    case 'extHold': {
      let flag;
      if (body.scope === 'dir') { if (!body.cwd) return; flag = replyHoldDirFlag(body.cwd); }
      else { if (!SID_RE.test(body.sid || '')) return; flag = path.join(HOLD_DIR, body.sid); }
      if (body.on === true) { mkdirp(HOLD_DIR); fs.writeFileSync(flag, ''); } else fs.rmSync(flag, { force: true });
      lastSessionsPush = ''; pushSessions();
      break;
    }
    case 'extReply': {
      if (!SID_RE.test(body.sid || '') || !String(body.text || '').trim()) return;
      // Claude still working? Queue it: it goes in the moment the Stop hook starts waiting (deliverQueuedReplies).
      // (Writing it now wouldn't work: the hook clears stale replies when a turn ends.)
      const rec = readJSON(path.join(STATUS_DIR, body.sid + '.json')) || {};
      if (rec.awaiting_reply) deliverReply(body.sid, body.text);
      else { queuedReplies.set(body.sid, queuedReplies.has(body.sid) ? queuedReplies.get(body.sid) + '\n\n' + body.text : body.text); lastSessionsPush = ''; pushSessions(); }
      break;
    }
    case 'extAttach': if (SID_RE.test(body.sid || '')) attachForReply(body.sid, body.kind || 'files'); break;
    case 'extAnswer': {
      if (!SID_RE.test(body.sid || '') || !/^p[0-9]+$/.test(body.pid || '')) return;
      const ans = { behavior: body.behavior || 'terminal' };
      if (Array.isArray(body.updatedPermissions) && body.updatedPermissions.length) ans.updatedPermissions = body.updatedPermissions;
      if (body.message) ans.message = body.message;
      if (body.updatedInput && typeof body.updatedInput === 'object') ans.updatedInput = body.updatedInput;
      mkdirp(ANSWERS_DIR);
      writeAtomic(path.join(ANSWERS_DIR, `${body.sid}.${body.pid}.json`), JSON.stringify(ans));
      break;
    }
    case 'selftestReport':
      if (selftest && typeof body.text === 'string') {
        fs.writeFileSync(selftest.report, body.text, 'utf8');
        setTimeout(() => { quitting = true; app.quit(); }, 500);
      }
      break;
    default: break;
  }
}

// ---------- session control ----------
function ensureSession(then) {
  if (session.isRunning) return then();
  ShellEnv.whenReady(() => {
    if (session.isRunning) return then();
    const r = resumeNext; resumeNext = null;
    if (startSession(r)) then();
  });
}

function startSession(resume) {
  const claude = ShellEnv.which('claude');
  if (!claude) {
    note('Couldn\'t find the `claude` CLI on your PATH (looked in ~/.local/bin too). Install Claude Code, then try again.', 'error');
    setOwn('error', "Can't find claude");
    return false;
  }
  if (!exists(S.cwd)) { note(`The folder ${S.cwd} doesn't exist any more, so Sassy is using your home folder.`, 'warn'); S.cwd = HOME; save(); }
  const extra = [];
  if (S.mode && S.mode !== 'default') extra.push('--permission-mode', S.mode);
  if (S.model) extra.push('--model', S.model);
  if (resume) extra.push('--resume', resume);
  try {
    const env = Object.assign({}, ShellEnv.env, { SASSY_CHILD: '1' });   // our own chat: the hook must not route it back to us
    session.start(claude, S.cwd, extra, env);
  } catch (e) {
    note("Couldn't start claude: " + e.message, 'error');
    return false;
  }
  session.control({ subtype: 'initialize' });
  pushMeta();
  return true;
}

function newChat() { session.stop(); sessionId = null; resumeNext = null; setOwn('idle', ''); pushMeta(true); }
const projectDir = (cwd = S.cwd) => path.join(HOME, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));

function continueLast() {
  const dir = projectDir();
  const files = listDir(dir).filter(f => f.endsWith('.jsonl'))
    .map(f => ({ f, t: (() => { try { return fs.statSync(path.join(dir, f)).mtimeMs; } catch (e) { return 0; } })() }))
    .sort((a, b) => b.t - a.t);
  if (!files.length) { note('No earlier conversation found for this folder, so this is a new chat.'); return; }
  const sid = files[0].f.slice(0, -6);
  session.stop();
  sessionId = sid;
  pushMeta(true);
  replay(path.join(dir, files[0].f));
  ShellEnv.whenReady(() => startSession(sid));
}

function replay(file) {
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return; }
  const lines = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    let o; try { o = JSON.parse(l); } catch (e) { continue; }
    if ((o.type === 'user' || o.type === 'assistant') && o.isMeta !== true && o.isSidechain !== true) lines.push(l);
  }
  toChat({ type: 'sassy', kind: 'replay_start', count: lines.length });
  for (const l of lines.slice(-400)) js(`sassy.recv(${jsLit(l)})`);
  toChat({ type: 'sassy', kind: 'replay_end' });
}

function continueSession(sid, dir) {
  session.stop();
  S.cwd = dir; save();
  const file = path.join(projectDir(), sid + '.jsonl');
  if (!exists(file)) {
    note(`Couldn't find that conversation's history, so this is a new chat in ${basename(dir)}.`, 'warn');
    sessionId = null; resumeNext = null; pushMeta(true); return;
  }
  sessionId = sid; resumeNext = null;
  setOwn('idle', '');
  pushMeta(true);
  replay(file);
  note("Continuing your terminal conversation here. Close it in the terminal so the two don't both reply.");
  ShellEnv.whenReady(() => startSession(sid));
}

async function pickFolder() {
  const r = await dialog.showOpenDialog(chatWin, { properties: ['openDirectory', 'createDirectory'], defaultPath: S.cwd, buttonLabel: 'Use This Folder' });
  if (r.canceled || !r.filePaths[0] || r.filePaths[0] === S.cwd) return;
  session.stop(); sessionId = null; resumeNext = null;
  S.cwd = r.filePaths[0]; save();
  setOwn('idle', '');
  pushMeta(true);
}

function openInTerminal() {
  const sid = sessionId;
  session.stop();
  resumeNext = sid;
  const env = Object.assign({}, ShellEnv.env || process.env);
  const claudeArgs = sid ? ['--resume', sid] : [];
  if (IS_WIN) {
    const claude = ShellEnv.which('claude') || 'claude';
    const viaCmd = () => {
      const line = `cd /d "${S.cwd}" && "${claude}" ${claudeArgs.join(' ')}`;
      spawn('cmd.exe', ['/c', 'start', '"Sassy"', 'cmd.exe', '/k', line], { env, detached: true, stdio: 'ignore', windowsVerbatimArguments: true, windowsHide: true }).unref();
    };
    try {
      const wt = spawn('wt.exe', ['-d', S.cwd, claude, ...claudeArgs], { env, detached: true, stdio: 'ignore' });
      wt.on('error', viaCmd);
      wt.unref();
    } catch (e) { viaCmd(); }
  } else if (IS_MAC) {
    const q = s => "'" + s.replace(/'/g, "'\\''") + "'";
    const cmd = `cd ${q(S.cwd)} && claude` + (sid ? ` --resume ${sid}` : '');
    const script = `tell application "Terminal"\nactivate\ndo script "${cmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\nend tell`;
    execFile('/usr/bin/osascript', ['-e', script], () => {});
  } else {
    spawn('x-terminal-emulator', ['-e', 'bash', '-lc', `cd '${S.cwd}' && claude ${claudeArgs.join(' ')}; exec bash`], { env, detached: true, stdio: 'ignore' }).unref();
  }
  note('Opened this conversation in a terminal. If you send another message here, Sassy picks it up again with everything you did there.');
  pushMeta();
}

/** Bring the app a terminal session runs in to the front (the hook records it as `app`). */
function focusApp(appId) {
  if (!appId) return;
  if (IS_MAC) { execFile('/usr/bin/osascript', ['-e', `tell application id "${appId.replace(/"/g, '')}" to activate`], () => {}); return; }
  if (!IS_WIN) return;
  const name = String(appId).replace(/^win:/, '');
  const procs = { vscode: 'Code', Code: 'Code', WindowsTerminal: 'WindowsTerminal', Claude: 'Claude', cursor: 'Cursor' }[name] || name.replace(/[^A-Za-z0-9_.-]/g, '');
  if (!procs) return;
  const ps = `$p = Get-Process -Name '${procs}' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1; ` +
    `if ($p) { (New-Object -ComObject WScript.Shell).AppActivate($p.Id) | Out-Null }`;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true }, () => {});
}

// ---------- attachments for terminal replies (files / new screenshot / latest screenshot) ----------
function thumbData(p) {
  if (!/\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(p)) return null;
  try {
    const img = nativeImage.createFromPath(p);
    if (img.isEmpty()) return null;
    const { width, height } = img.getSize();
    const h = 92, w = Math.max(1, Math.min(240, Math.round(width * h / height)));
    return img.resize({ width: w, height: h, quality: 'good' }).toDataURL();
  } catch (e) { return null; }
}

function screenshotDirs() {
  const dirs = [];
  if (IS_MAC) {
    try {
      const loc = require('child_process').execFileSync('/usr/bin/defaults', ['read', 'com.apple.screencapture', 'location'], { encoding: 'utf8' }).trim();
      if (loc) dirs.push(loc.replace(/^~/, HOME));
    } catch (e) {}
  } else {
    let pics = path.join(HOME, 'Pictures'); try { pics = app.getPath('pictures'); } catch (e) {}
    dirs.push(path.join(pics, 'Screenshots'), path.join(HOME, 'OneDrive', 'Pictures', 'Screenshots'), pics);
    for (const d of listDir(HOME)) if (/^OneDrive/.test(d)) dirs.push(path.join(HOME, d, 'Pictures', 'Screenshots'), path.join(HOME, d, 'Pictures'));
  }
  dirs.push(path.join(HOME, 'Desktop'));
  return [...new Set(dirs)];
}

function latestScreenshot() {
  let best = null;
  const consider = (p, t) => { if (!best || t > best.t) best = { p, t }; };
  for (const dir of screenshotDirs()) for (const f of listDir(dir)) {
    const low = f.toLowerCase();
    if (!/^(screenshot|screen shot|cleanshot|snip)/.test(low) || !/\.(png|jpe?g|heic|tiff?|gif)$/.test(low)) continue;
    try { const st = fs.statSync(path.join(dir, f)); consider(path.join(dir, f), st.birthtimeMs || st.mtimeMs); } catch (e) {}
  }
  for (const f of listDir(ATTACH_DIR)) if (f.startsWith('sassy-shot-')) {
    try { const st = fs.statSync(path.join(ATTACH_DIR, f)); consider(path.join(ATTACH_DIR, f), st.birthtimeMs || st.mtimeMs); } catch (e) {}
  }
  return best && best.p;
}

async function attachForReply(sid, kind) {
  const sendFiles = paths => toChat({ type: 'sassy', kind: 'extAttached', sid,
    files: paths.map(p => { const f = { path: p, name: basename(p) }; const t = thumbData(p); if (t) f.thumb = t; return f; }) });
  const fail = m => toChat({ type: 'sassy', kind: 'extAttachErr', sid, text: m });
  if (kind === 'latest') {
    const p = latestScreenshot();
    if (p) sendFiles([p]); else fail('No screenshot found in ' + screenshotDirs().slice(0, 2).map(d => d.replace(HOME, '~')).join(' or ') + '.');
    return;
  }
  if (kind === 'shot') {
    mkdirp(ATTACH_DIR);
    for (const f of listDir(ATTACH_DIR)) {
      const p = path.join(ATTACH_DIR, f);
      try { if (Date.now() - fs.statSync(p).mtimeMs > 7 * 86400e3) fs.rmSync(p, { force: true }); } catch (e) {}
    }
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
    const out = path.join(ATTACH_DIR, `sassy-shot-${stamp}.png`);
    const wasVisible = chatWin.isVisible();
    chatWin.hide();                                   // step aside so the region can be anywhere
    const back = () => { if (wasVisible) showChat(); };
    if (IS_MAC) {
      execFile('/usr/sbin/screencapture', ['-i', '-x', out], () => {
        back();
        if (exists(out)) sendFiles([out]);
        else fail('Screenshot cancelled. (If nothing was captured, allow Sassy under System Settings › Privacy & Security › Screen Recording.)');
      });
      return;
    }
    if (IS_WIN) {
      // Snip & Sketch / Snipping Tool overlay puts the region on the clipboard: wait for a new image there.
      const before = clipboard.readImage();
      const sig = before.isEmpty() ? '' : before.toDataURL().slice(-200);
      shell.openExternal('ms-screenclip:').catch(() => {});
      const t0 = Date.now();
      const poll = setInterval(() => {
        const img = clipboard.readImage();
        const s = img.isEmpty() ? '' : img.toDataURL().slice(-200);
        if (s && s !== sig) {
          clearInterval(poll);
          fs.writeFileSync(out, img.toPNG());
          back(); sendFiles([out]);
        } else if (Date.now() - t0 > 90e3) {
          clearInterval(poll); back(); fail('Screenshot cancelled (nothing new on the clipboard after 90 s).');
        }
      }, 400);
      return;
    }
    back(); fail('Screenshots from Sassy are not supported on this system. Use 📎 to attach a file.');
    return;
  }
  const r = await dialog.showOpenDialog(chatWin, {
    title: 'Attach for Claude', buttonLabel: 'Attach', message: 'Claude in the terminal gets these as file paths and reads them.',
    properties: IS_MAC ? ['openFile', 'openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'],
  });
  if (!r.canceled && r.filePaths.length) sendFiles(r.filePaths);
}

// ---------- notifications ----------
// The toast is silent whenever Sassy plays her own sound for it, so you never hear two at once.
function notify(text, sound = true, sid = null) {
  if (S.muted || !Notification.isSupported()) return;
  const n = new Notification({ title: 'Sassy 🐶', body: text, silent: !sound || soundsOn(), icon: path.join(__dirname, 'icon.png') });
  n.on('click', () => { showChat(); js(sid ? `sassy.showSessions(true, ${jsLit(sid)})` : 'sassy.showSessions(false)'); });
  n.show();
}

// ---------- sounds ----------
// One sound per event. ~/.claude-pet/<custom>.(wav|mp3|m4a|ogg|aiff|caf) overrides the synthesized one.
const SOUNDS = {
  done:    { label: 'Task done · happy woof',        custom: 'done',  file: 'sassy-woof.wav',    make: Woof.makeWav },
  waiting: { label: 'Needs you · double yip',        custom: 'alert', file: 'sassy-alert.wav',   make: Woof.makeAlertWav },
  fail:    { label: 'Failed · sad whimper',          custom: 'fail',  file: 'sassy-whimper.wav', make: Woof.makeWhimperWav },
  long:    { label: 'Long task · sleepy yawn',       custom: 'long',  file: 'sassy-yawn.wav',    make: Woof.makeYawnWav },
  brief:   { label: 'Day plan ready · hello',        custom: 'hello', file: 'sassy-hello.wav',   make: Woof.makeHelloWav },
};
const VOLUMES = [['Soft', 0.35], ['Normal', 0.7], ['Loud', 1]];
const sndPref = () => (S.sounds = Object.assign({ volume: 0.7, quiet: false, off: {} }, S.sounds || {}));
const inQuietHours = () => { const h = new Date().getHours(); return sndPref().quiet && (h >= 22 || h < 8); };
const soundsOn = () => !S.woofOff && !inQuietHours();
function playSound(evt, force = false) {
  const def = SOUNDS[evt], pref = sndPref();
  if (!def) return;
  if (!force && (!soundsOn() || pref.off[evt] || (evt !== 'waiting' && Date.now() - lastWoof < 2000))) return;
  // "needs you" may interrupt anything; other sounds don't cut off a playing alert
  lastWoof = Date.now();
  let file = null;
  for (const ext of ['wav', 'mp3', 'm4a', 'ogg', 'aiff', 'caf']) { const p = path.join(ROOT, `${def.custom}.${ext}`); if (exists(p)) { file = p; break; } }
  if (!file) { file = path.join(ROOT, def.file); if (!exists(file)) { try { fs.writeFileSync(file, def.make()); } catch (e) {} } }
  const url = require('url').pathToFileURL(file).href;
  petJS(`(() => { try { window.__sassyAudio && window.__sassyAudio.pause(); const a = window.__sassyAudio = new Audio(${jsLit(url)}); a.volume = ${Math.max(0, Math.min(1, pref.volume))}; a.play().catch(() => {}); } catch (e) {} })()`);
}
const woof = (force = false) => playSound('done', force);
const whimper = (force = false) => playSound('fail', force);
const alertSound = (force = false) => playSound('waiting', force);
function yawn(force = false) { playSound('long', force); petJS('window.pet && pet.yawn()'); }

function soundsMenu() {
  const pref = sndPref();
  return { label: 'Sounds', submenu: [
    { label: 'Puppy sounds on', type: 'checkbox', checked: !S.woofOff, click: m => { S.woofOff = !m.checked; save(); } },
    { label: 'Quiet hours (22:00–08:00)', type: 'checkbox', checked: !!pref.quiet, click: m => { pref.quiet = m.checked; save(); } },
    { type: 'separator' },
    ...VOLUMES.map(([l, v]) => ({ label: 'Volume: ' + l, type: 'radio', checked: Math.abs(pref.volume - v) < 0.01,
      click: () => { pref.volume = v; save(); playSound('done', true); } })),
    { type: 'separator' },
    ...Object.entries(SOUNDS).map(([k, d]) => ({ label: d.label, type: 'checkbox', checked: !pref.off[k],
      click: m => { if (m.checked) delete pref.off[k]; else pref.off[k] = true; save(); } })),
    { type: 'separator' },
    { label: 'Preview', submenu: Object.entries(SOUNDS).map(([k, d]) => ({ label: d.label, click: () => { playSound(k, true); if (k === 'long') petJS('window.pet && pet.yawn()'); } })) },
    { label: 'Use my own sounds…', click: () => { mkdirp(ROOT); shell.openPath(ROOT); dialog.showMessageBox({ type: 'info', title: 'Sassy', message: 'Drop your own sound files here',
      detail: 'Name them done, alert, fail, long or hello (.wav, .mp3, .m4a or .ogg). Sassy uses them instead of her own.' }); } },
  ] };
}

// ---------- stream handling ----------
function handleLine(line, o) {
  const type = o.type || '';
  const chatActive = chatWin.isFocused();
  switch (type) {
    case 'stream_event': {
      const ev = o.event || {};
      if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'thinking_delta' && ownState !== 'waiting') setOwn('working', 'Thinking…');
      break;
    }
    case 'system': if (o.subtype === 'init' && o.session_id) sessionId = o.session_id; break;
    case 'assistant': {
      if (typeof o.parent_tool_use_id === 'string') break;
      for (const c of (o.message && Array.isArray(o.message.content)) ? o.message.content : []) {
        if (c.type === 'tool_use') setOwn('working', describeTool(c.name || '', c.input || {}));
        else if (c.type === 'text' && ownState !== 'waiting') setOwn('working', 'Writing…');
      }
      break;
    }
    case 'control_request': {
      const rid = o.request_id || '', req = o.request || {};
      if (req.subtype === 'can_use_tool') {
        const tool = req.tool_name || '';
        // safety rules: answer routine prompts without bothering you (never questions or plans)
        const dec = Rules.decide(tool, req.input || {}, S.cwd);
        if (dec.decision === 'allow' || dec.decision === 'deny') {
          const allow = dec.decision === 'allow';
          session.respond(rid, allow ? { behavior: 'allow', updatedInput: req.input || {} }
            : { behavior: 'deny', message: `Blocked by the user's safety rule ${dec.rule}. Don't retry it; ask the user what they want instead.` });
          Rules.record({ src: 'chat', tool, input: clipInput(req.input), decision: dec.decision, rule: dec.rule, cwd: S.cwd });
          note(`${allow ? '✓ Auto-allowed' : '✕ Blocked'} ${req.display_name || tool} · rule ${dec.rule}`, allow ? 'auto' : 'auto block');
          setOwn('working', allow ? 'On it…' : 'Blocked by a rule');
          return;            // no card for this one
        }
        ownPending.set(rid, { tool, input: req.input || {}, display: req.display_name || tool, since: nowS() });
        const t = tool === 'AskUserQuestion' ? 'Woof! I have a question' : tool === 'ExitPlanMode' ? 'Woof! Plan ready to review'
          : `Woof! OK to use ${req.display_name || tool}?`;
        setOwn('waiting', t);
        if (!chatActive) { alertSound(); notify(t.replace('Woof! ', '')); }
      } else {
        session.respondError(rid, `Sassy can't handle ${req.subtype || 'this request'} yet`);
      }
      break;
    }
    case 'control_cancel_request': ownPending.delete(o.request_id); setOwn('working', 'On it…'); break;
    case 'result': {
      ownPending.clear();
      const isErr = o.is_error === true || (o.subtype || '') !== 'success';
      recordUsage({ src: 'chat', ok: !isErr && !interrupted, cost: o.total_cost_usd || 0, ms: o.duration_ms || 0, cwd: S.cwd });
      if (interrupted) { setOwn('stopped', 'Stopped!'); interrupted = false; }
      else if (isErr) { setOwn('error', 'Hmm, something went wrong'); whimper(); }
      else {
        setOwn('done', 'All done!');
        woof();
        if (!chatActive && (o.duration_ms || 0) > 15000) notify('All done in ' + basename(S.cwd), S.woofOff);
      }
      break;
    }
    default: break;
  }
  js(`sassy.recv(${jsLit(line)})`);
}

function handleExit(code, err, intentional) {
  if (!intentional) {
    resumeNext = sessionId;
    toChat({ type: 'sassy', kind: 'exit', code, stderr: String(err || '').slice(-1500) });
    if (code !== 0) { setOwn('error', 'Claude stopped'); whimper(); } else setOwn('idle', '');
  }
  pushMeta();
}

// ---------- pet status (this chat + terminal / desktop sessions via hooks) ----------
const yawnDue = (elapsed, done) => done < 3 && elapsed >= 60 + done * 180;
const stillOn = elapsed => `Still on it… ${Math.floor(elapsed / 60)}m`;
function variantFor(t) {
  if (t.startsWith('Reading')) return 'reading';
  if (t.startsWith('Sniffing') || t.startsWith('Fetching')) return 'sniffing';
  if (t.startsWith('Thinking') || !t) return 'thinking';
  return 'typing';
}
// three finished tasks within 20 minutes: confetti party
const doneTimes = [];
function celebrate(text) {
  celebrateUntil = Date.now() + 3000; celebrateText = text;
  const now = Date.now(); doneTimes.push(now);
  while (doneTimes.length && now - doneTimes[0] > 20 * 60e3) doneTimes.shift();
  if (doneTimes.length >= 3) { doneTimes.length = 0; celebrateText = 'Three in a row! 🎉'; setTimeout(() => petJS('window.pet && pet.party && pet.party()'), 300); }
}

function setOwn(s, t) {
  if (s === 'working' || s === 'waiting') { if (ownWorkStart == null) { ownWorkStart = nowS(); yawnCounts.own = 0; } }
  else ownWorkStart = null;
  if (s === 'done' && ownState !== 'done') celebrate(t);
  ownState = s; ownText = t; ownTS = nowS();
  clearTimeout(resetWork);
  if (s === 'done' || s === 'error' || s === 'stopped' || (s === 'idle' && t)) {
    resetWork = setTimeout(() => { if (ownState === s) { ownState = 'idle'; ownText = ''; refreshPet(); } },
      (s === 'error' ? 25 : s === 'stopped' ? 3 : 12) * 1000);
  }
  refreshPet();
}

function externalStatuses() {
  const out = [], now = nowS();
  for (const f of listDir(STATUS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const p = path.join(STATUS_DIR, f);
    const o = readJSON(p); if (!o) continue;
    const id = o.session_id || f, ts = o.ts || 0, age = now - ts;
    if (age > 86400) { try { fs.rmSync(p, { force: true }); fs.rmSync(p + '.lock', { force: true }); } catch (e) {} continue; }
    if (id === sessionId || o.own === true) continue;
    const state = o.state || 'idle';
    const limit = { waiting: 3600, working: 900, error: 60, done: 12 }[state] || 0;
    if (age > limit) continue;
    out.push({ state, text: o.text || '', app: o.app, ts, id, since: typeof o.since === 'number' ? o.since : null });
  }
  return out;
}

function topStatus() {
  const all = externalStatuses();
  all.push({ state: ownState, text: ownText, ts: ownTS, id: 'own', since: ownWorkStart });
  return all.reduce((best, a) => {
    if (!best) return a;
    const pa = PRIO[a.state] || 0, pb = PRIO[best.state] || 0;
    return pa !== pb ? (pa > pb ? a : best) : (a.ts > best.ts ? a : best);
  }, null);
}

function pushSessions() {
  const list = [], now = nowS();
  for (const f of listDir(STATUS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const o = readJSON(path.join(STATUS_DIR, f));
    if (!o || o.own === true || o.session_id === sessionId) continue;
    const ts = o.ts || 0, st = o.state || '';
    if (now - ts > 12 * 3600 || (st === 'working' && now - ts > 900)) continue;
    if (o.session_id) o.hold = exists(path.join(HOLD_DIR, o.session_id));
    if (o.cwd) o.holdDir = exists(replyHoldDirFlag(o.cwd));
    o.queued = queuedReplies.has(o.session_id);
    list.push(o);
  }
  list.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const key = JSON.stringify(list);
  if (key === lastSessionsPush) return;
  lastSessionsPush = key;
  toChat({ type: 'sassy', kind: 'sessions', list, now });
}

function refreshPet() {
  if (!petWin) return;
  // heartbeat: the PermissionRequest / Stop hooks only wait for an answer while Sassy is running
  try { const t = new Date(); fs.utimesSync(ALIVE, t, t); } catch (e) { try { fs.writeFileSync(ALIVE, ''); } catch (e2) {} }
  autoAnswerTerminal();
  deliverQueuedReplies();
  pushSessions();
  const ext = externalStatuses();
  escalate(ext);
  for (const s of ext) if (s.state === 'waiting' && !notifiedWaiting.has(s.id + s.ts)) {
    notifiedWaiting.add(s.id + s.ts);
    alertSound();
    notify(s.text ? s.text.replace('Woof! ', '') : 'A Claude session needs you', true, s.id);
  }
  for (const s of ext) if ((s.state === 'done' || s.state === 'error') && !woofedKeys.has(s.id + s.ts)) {
    woofedKeys.add(s.id + s.ts);
    if (s.state === 'done') { woof(); celebrate(s.text); } else whimper();
  }
  const now = nowS();
  const working = ext.filter(s => s.state === 'working' && s.since != null);
  if (ownState === 'working' && ownWorkStart != null) working.push({ state: 'working', id: 'own', since: ownWorkStart });
  for (const w of working) {
    const key = w.id === 'own' ? 'own' : w.id + w.since;
    const n = yawnCounts[key] || 0;
    if (yawnDue(now - w.since, n)) { yawnCounts[key] = n + 1; yawn(); }
  }
  let top = topStatus(); if (!top) return;
  if (Date.now() < celebrateUntil && top.state !== 'waiting') top = { state: 'done', text: celebrateText, ts: now, id: 'celebrate' };
  let text = top.text || '';
  let variant = top.state === 'working' ? variantFor(text) : '';
  if (top.state === 'working' && top.since != null && now - top.since >= 60) { text = stillOn(now - top.since); variant = 'tired'; }
  const busy = ext.filter(s => s.state === 'working' || s.state === 'waiting').length + (ownState === 'working' || ownState === 'waiting' ? 1 : 0);
  if (busy > 1 && (top.state === 'working' || top.state === 'waiting')) text += `  (+${busy - 1})`;
  const key = top.state + '|' + variant + '|' + text;
  if (key === shownKey) return;
  shownKey = key;
  petJS(`window.pet && pet.set(${jsLit(top.state)}, ${jsLit(text)}, ${jsLit(variant)})`);
}

// ---------- terminal hooks (explicit approval: the diff is shown before anything changes) ----------
// =====================================================================================================
// Power features (Windows + macOS): safety rules, quick answers, escalation, drop-on-pet, usage digest,
// and "Plan my day with Sassy" (your buddy reads email / chat / calendar through your Claude connectors).
// =====================================================================================================
const ownPending = new Map();              // request_id -> {tool, input, display, since}: cards open in Sassy's chat
const queuedReplies = new Map();           // session_id -> text typed while Claude was still working
function deliverReply(sid, text) {
  mkdirp(REPLIES_DIR);
  writeAtomic(path.join(REPLIES_DIR, sid + '.json'), JSON.stringify({ text }));
}
/** A held terminal session started waiting: hand it the reply you queued while it was busy. */
function deliverQueuedReplies() {
  for (const [sid, text] of queuedReplies) {
    const rec = readJSON(path.join(STATUS_DIR, sid + '.json'));
    if (!rec) { queuedReplies.delete(sid); continue; }
    if (rec.awaiting_reply) { deliverReply(sid, text); queuedReplies.delete(sid); lastSessionsPush = ''; }
  }
}
const autoDone = new Set();                // terminal pending ids already answered by a rule
const escalated = new Set();
const USAGE = path.join(ROOT, 'usage.jsonl');
const clipInput = i => { try { const s = JSON.stringify(i || {}); return s.length > 400 ? s.slice(0, 400) + '…' : JSON.parse(s); } catch (e) { return {}; } };
function recordUsage(e) { try { fs.appendFileSync(USAGE, JSON.stringify(Object.assign({ ts: nowS() }, e)) + '\n'); } catch (er) {} }
function readJSONL(f) { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); } catch (e) { return []; } }

function writeExtAnswer(sid, pid, ans) {
  if (process.env.SASSY_DEBUG) console.log('[sassy] answer', sid, pid, JSON.stringify(ans));
  mkdirp(ANSWERS_DIR);
  writeAtomic(path.join(ANSWERS_DIR, `${sid}.${pid}.json`), JSON.stringify(ans));
}

/** Terminal sessions: answer pending prompts that your rules cover (runs every second from refreshPet). */
function autoAnswerTerminal() {
  for (const f of listDir(STATUS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const o = readJSON(path.join(STATUS_DIR, f));
    if (!o || o.own || !SID_RE.test(o.session_id || '')) continue;
    for (const p of o.pending || []) {
      const key = o.session_id + ':' + p.id;
      if (autoDone.has(key) || !/^p[0-9]+$/.test(p.id || '') || exists(path.join(ANSWERS_DIR, `${o.session_id}.${p.id}.json`))) continue;
      const dec = Rules.decide(p.tool_name, p.tool_input || {}, o.cwd || '');
      if (dec.decision !== 'allow' && dec.decision !== 'deny') continue;
      autoDone.add(key);
      writeExtAnswer(o.session_id, p.id, dec.decision === 'allow' ? { behavior: 'allow' }
        : { behavior: 'deny', message: `Blocked by the user's safety rule ${dec.rule}. Don't retry it; ask the user what they want instead.` });
      Rules.record({ src: 'terminal', sid: o.session_id, tool: p.tool_name, input: clipInput(p.tool_input), decision: dec.decision, rule: dec.rule, cwd: o.cwd });
    }
  }
}

/** Ctrl+Alt+Y / Ctrl+Alt+N: answer the oldest waiting prompt from any app. Questions and plans open the chat. */
function quickAnswer(allow) {
  if (process.env.SASSY_DEBUG) console.log('[sassy] quickAnswer', allow);
  const label = allow ? '✓ Allowed (Ctrl+Alt+Y)' : '✕ Denied (Ctrl+Alt+N)';
  const own = [...ownPending.entries()].sort((a, b) => a[1].since - b[1].since)[0];
  if (own) {
    const [rid, p] = own;
    if (p.tool === 'AskUserQuestion' || p.tool === 'ExitPlanMode') { showChat(); return; }
    session.respond(rid, allow ? { behavior: 'allow', updatedInput: p.input } : { behavior: 'deny', message: "The user denied this. Don't do it; ask what they want instead." });
    ownPending.delete(rid);
    toChat({ type: 'sassy', kind: 'cardDone', id: rid, label });
    Rules.record({ src: 'hotkey', tool: p.tool, input: clipInput(p.input), decision: allow ? 'allow' : 'deny' });
    setOwn('working', allow ? 'On it…' : 'Okay, not doing that');
    return;
  }
  // terminal sessions: oldest pending prompt
  let best = null;
  for (const f of listDir(STATUS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const o = readJSON(path.join(STATUS_DIR, f));
    if (!o || o.own) continue;
    for (const p of o.pending || []) {
      // skip prompts already answered (by a rule or an earlier key press) that the hook hasn't collected yet
      if (autoDone.has(o.session_id + ':' + p.id) || exists(path.join(ANSWERS_DIR, `${o.session_id}.${p.id}.json`))) continue;
      if (!best || (p.ts || 0) < (best.p.ts || 0)) best = { o, p };
    }
  }
  if (!best) { petJS(`window.pet && pet.set('idle', 'Nothing is waiting on you', '')`); setTimeout(() => { shownKey = ''; refreshPet(); }, 2500); return; }
  if (best.p.tool_name === 'AskUserQuestion' || best.p.tool_name === 'ExitPlanMode') { showChat(); js(`sassy.showSessions(true, ${jsLit(best.o.session_id)})`); return; }
  writeExtAnswer(best.o.session_id, best.p.id, allow ? { behavior: 'allow' } : { behavior: 'deny', message: "The user denied this. Don't do it; ask what they want instead." });
  Rules.record({ src: 'hotkey', sid: best.o.session_id, tool: best.p.tool_name, input: clipInput(best.p.tool_input), decision: allow ? 'allow' : 'deny' });
  petJS(`window.pet && pet.set('working', ${jsLit(allow ? 'Allowed ✓ ' + basename(best.o.cwd) : 'Denied ✕ ' + basename(best.o.cwd))}, 'typing')`);
  setTimeout(() => { shownKey = ''; refreshPet(); }, 2000);
}

/** Something has waited on you too long: bubble → woof (60 s) → toast again (3 min). */
function escalate(ext) {
  const now = nowS(), waiting = ext.filter(s => s.state === 'waiting').map(s => ({ id: s.id, text: s.text, since: s.ts }));
  const own = [...ownPending.values()].sort((a, b) => a.since - b.since)[0];
  if (own) waiting.push({ id: 'own', text: `OK to use ${own.display}?`, since: own.since });
  for (const w of waiting) {
    const age = now - (w.since || now), k1 = w.id + ':' + Math.floor(w.since) + ':1', k2 = w.id + ':' + Math.floor(w.since) + ':2';
    if (age > 60 && !escalated.has(k1)) { escalated.add(k1); alertSound(); petJS('window.pet && pet.hover(true)'); setTimeout(() => petJS('window.pet && pet.hover(false)'), 2500); }
    if (age > 180 && !escalated.has(k2)) { escalated.add(k2); alertSound(); notify('Still waiting on you: ' + String(w.text || '').replace('Woof! ', ''), true, w.id === 'own' ? null : w.id); }
  }
}

/** Files, folders or links dropped on the pet go into the chat composer. */
function onDrop(paths, urls) {
  const items = [...(paths || []), ...(urls || [])].filter(Boolean);
  if (!items.length) return;
  showChat();
  toChat({ type: 'sassy', kind: 'insert', text: 'Take a look at ' + (items.length > 1 ? 'these' : 'this') + ':\n' + items.map(p => '- ' + p).join('\n') + '\n' });
  petJS(`window.pet && pet.set('working', 'Ooh, what did you bring me?', 'sniffing')`);
  setTimeout(() => { shownKey = ''; refreshPet(); }, 2500);
}

/** "Plan my day with Sassy": a fresh chat in your home folder, so you can follow up on anything she finds. */
function planDay() {
  showChat();
  session.stop(); sessionId = null; resumeNext = null;
  if (S.cwd !== HOME) { S.cwd = HOME; save(); }
  pushMeta(true);
  note('☀ Sassy is reading your email, chat threads and calendar (read-only) to plan your day.');
  setTimeout(() => toChat({ type: 'sassy', kind: 'send', text: Buddy.prompt() }), 300);
}

/** Every weekday at S.briefTime ("08:30"): run the plan in the background, toast when it's ready. */
let briefRunning = false;
function briefTick() {
  if (!S.briefTime || briefRunning) return;
  const now = new Date(), [hh, mm] = S.briefTime.split(':').map(Number);
  if (now.getDay() === 0 || now.getDay() === 6) return;
  if (now.getHours() * 60 + now.getMinutes() < hh * 60 + mm) return;
  if (exists(Buddy.todayFile()) || S.briefFailedOn === now.toDateString()) return;
  const claude = ShellEnv.which('claude'); if (!claude || !ShellEnv.env) return;
  briefRunning = true;
  Buddy.runHeadless({ claude, cwd: HOME, mode: S.mode === 'default' ? 'auto' : S.mode, env: Object.assign({}, ShellEnv.env, { SASSY_CHILD: '1' }) })
    .then(({ file }) => { playSound('brief'); notify('☀ Your plan for today is ready', true); S.lastBrief = file; save(); petJS(`window.pet && pet.set('done', 'Your day plan is ready!', '')`); })
    .catch(e => { S.briefFailedOn = now.toDateString(); save(); console.warn('brief failed', e.message); })
    .finally(() => { briefRunning = false; });
}
function showBrief() {
  const f = exists(Buddy.todayFile()) ? Buddy.todayFile() : S.lastBrief;
  if (!f || !exists(f)) { planDay(); return; }
  showChat(); pushMeta(true);
  toChat({ type: 'assistant', message: { id: 'brief-' + Date.now(), content: [{ type: 'text', text: fs.readFileSync(f, 'utf8') }] } });
}

const assistantMd = text => toChat({ type: 'assistant', message: { id: 'sassy-' + Date.now(), content: [{ type: 'text', text }] } });

function showDigest() {
  showChat();
  const now = nowS(), day = 86400;
  const sum = (rows, since) => {
    const r = rows.filter(x => x.ts >= since);
    return { n: r.length, ok: r.filter(x => x.ok).length, cost: r.reduce((a, x) => a + (x.cost || 0), 0), min: r.reduce((a, x) => a + (x.ms || 0), 0) / 60000 };
  };
  const u = readJSONL(USAGE), d = readJSONL(Rules.LOG);
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const t = sum(u, midnight / 1000), w = sum(u, now - 7 * day);
  const auto = d.filter(x => x.ts >= now - 7 * day);
  const folders = {}; u.filter(x => x.ts >= now - 7 * day).forEach(x => { const k = basename(x.cwd); folders[k] = (folders[k] || 0) + (x.cost || 0); });
  const top = Object.entries(folders).sort((a, b) => b[1] - a[1]).slice(0, 3);
  assistantMd(`## Your Sassy digest
| | Today | Last 7 days |
|---|---|---|
| Tasks finished | ${t.n} | ${w.n} |
| Succeeded | ${t.ok} | ${w.ok} |
| Claude time | ${t.min.toFixed(1)} min | ${w.min.toFixed(1)} min |
| Cost (Sassy chats) | $${t.cost.toFixed(2)} | $${w.cost.toFixed(2)} |
| Prompts answered for you | ${auto.filter(x => x.ts >= midnight / 1000).length} | ${auto.length} |

${top.length ? '**Most expensive folders this week:** ' + top.map(([k, v]) => `${k} ($${v.toFixed(2)})`).join(', ') : ''}

Terminal sessions' cost isn't visible to Sassy; run \`/cost\` there.`);
}

function showRules() {
  showChat();
  const r = Rules.load(), last = readJSONL(Rules.LOG).slice(-8).reverse();
  assistantMd(`## Safety rules ${r.enabled ? '(on)' : '(off)'}
Sassy answers routine prompts from these rules. **Deny** beats **ask** beats **allow**; anything else shows a card. Questions and plans always come to you. An allow rule never covers chained commands (\`&&\`, \`;\`, \`|\`, \`$( )\`).

**Allow:** ${r.allow.map(x => '`' + x + '`').join(' · ')}

**Always ask:** ${r.ask.map(x => '`' + x + '`').join(' · ')}

**Deny:** ${r.deny.map(x => '`' + x + '`').join(' · ')}

Edit them in \`${Rules.FILE}\` (changes apply right away). Turn them off from the pet's right-click menu.

${last.length ? '**Recent decisions:**\n' + last.map(x => `- ${new Date(x.ts * 1000).toLocaleTimeString()} · ${x.decision} · ${x.tool} ${x.input && x.input.command ? '`' + String(x.input.command).slice(0, 60) + '`' : ''} · ${x.rule || x.src}`).join('\n') : ''}`);
}

function findPython() {
  const cands = IS_WIN ? [['py', ['-3']], ['python', []], ['python3', []]] : [['python3', []], ['python', []]];
  for (const [c, pre] of cands) {
    try {
      const out = require('child_process').execFileSync(c, [...pre, '-c', 'import sys;print(sys.executable)'], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim();
      if (out) return out;
    } catch (e) {}
  }
  return null;
}

function runInstaller(py, args) {
  return new Promise(res => execFile(py, ['-I', path.join(HOOKS_SRC, 'install-hooks.py'), ...args],
    { encoding: 'utf8', windowsHide: true, env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }) },
    (err, out, errOut) => res({ ok: !err, out: String(out || '') + String(errOut || '') })));
}

async function setupHooks() {
  const py = findPython();
  if (!py) {
    dialog.showMessageBox({ type: 'info', title: 'Sassy', message: 'Python 3 is needed to track terminal sessions.',
      detail: 'Install Python 3 (python.org or the Microsoft Store), then choose “Track Terminal Sessions…” again.' });
    return;
  }
  const dry = await runInstaller(py, ['--dry-run']);
  const r = await dialog.showMessageBox({
    type: 'question', title: 'Track terminal sessions', buttons: ['Install hooks', 'Cancel'], defaultId: 1, cancelId: 1,
    message: 'Add Sassy’s hooks to ~/.claude/settings.json?',
    detail: 'Sassy then mirrors your terminal Claude sessions (status, live feed, approvals, replies). Your existing hooks are kept and a timestamped backup is made.\n\n' + dry.out.slice(0, 3500),
  });
  if (r.response !== 0) return;
  const res = await runInstaller(py, []);
  dialog.showMessageBox({ type: res.ok ? 'info' : 'error', title: 'Sassy', message: res.ok ? 'Hooks installed.' : 'Installing hooks failed.', detail: res.out.slice(-2000) });
  pushMeta();
}

// ---------- app ----------
const argv = process.argv;
const st = argv.indexOf('--selftest');
if (st >= 0 && argv.length > st + 3) {
  selftest = { dir: argv[st + 1], prompt: argv[st + 2], report: argv[st + 3] };
  S.cwd = path.resolve(selftest.dir); S.mode = 'default';
}

if (!selftest && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showChat());
  if (IS_WIN) app.setAppUserModelId(app.isPackaged ? APP_ID : process.execPath);
  app.whenReady().then(() => {
    if (IS_MAC) {
      app.dock && app.dock.hide();
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { label: 'Sassy', submenu: [{ role: 'quit', label: 'Quit Sassy' }] }, { role: 'editMenu' }, { role: 'windowMenu' }]));
    } else {
      Menu.setApplicationMenu(null);
    }
    mkdirp(STATUS_DIR);
    // re-synthesize the sounds with the current tuning
    for (const d of Object.values(SOUNDS)) { try { fs.writeFileSync(path.join(ROOT, d.file), d.make()); } catch (e) {} }
    buildPet();
    buildChat();
    ShellEnv.load();
    session.onLine = handleLine;
    session.onExit = handleExit;
    setInterval(refreshPet, 1000);
    setInterval(hubTick, 3000);
    if (!globalShortcut.register(HOTKEY, toggleChat)) console.warn('Sassy: hotkey ' + HOTKEY + ' is taken by another app');
    for (const [key, allow] of [['Control+Alt+Y', true], ['Control+Alt+N', false]])
      if (!globalShortcut.register(key, () => quickAnswer(allow))) console.warn('Sassy: hotkey ' + key + ' is taken by another app');
    setInterval(briefTick, 60 * 1000);
    // she watches your cursor around the screen (inside her own window the page tracks it itself)
    let lastLook = '';
    setInterval(() => {
      if (!petWin || drag || petMini || hubOpen || !petWin.isVisible()) return;
      const c = screen.getCursorScreenPoint(), b = petWin.getBounds(), s = effScale();
      if (c.x >= b.x && c.x < b.x + b.width && c.y >= b.y && c.y < b.y + b.height) return;
      const cx = petBox.x + PET_W * s * 0.5, cy = petBox.y + PET_H * s * 0.6, dx = c.x - cx, dy = c.y - cy;
      if (Math.hypot(dx, dy) > 600) return;
      const k = `${Math.round(dx / 20)},${Math.round(dy / 20)}`; if (k === lastLook) return; lastLook = k;
      petJS(`window.pet && pet.look && pet.look(${(dx / 300).toFixed(2)}, ${(dy / 300).toFixed(2)})`);
    }, 120);
    Rules.load();                      // writes the default rules file on first run
    if (selftest) setTimeout(showChat, 800);
    screen.on('display-removed', () => { const wa = screen.getPrimaryDisplay().workArea; if (!screen.getAllDisplays().some(d => petBox.x >= d.bounds.x && petBox.x < d.bounds.x + d.bounds.width)) { petBox = { x: wa.x + wa.width - PET_W * S.scale - 24, y: wa.y + wa.height - PET_H * S.scale - 24 }; applyScale(false); } });
  });
  app.on('window-all-closed', () => { /* the pet lives on; quit from its menu */ });
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => { globalShortcut.unregisterAll(); session.stop(); });
}
