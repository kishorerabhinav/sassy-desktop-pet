// Sassy's notification hub (port of src/hub.swift): everything that wants your attention, in one dream circle.
// Sources (all read-only, all local):
//   - Windows notification database (%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db): Teams, Outlook,
//     Slack, anything that raised a toast. (macOS Notification Center is read by the native Swift build only.)
//   - Tableau extract refresh tracker status files (~/.config/tableau-empty-extract/status_*.json)
//   - Claude sessions from the hook files (~/.claude-pet/sessions/*.json): waiting / done / error
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = os.homedir();
const IS_WIN = process.platform === 'win32';
const ROOT = path.join(HOME, '.claude-pet');
const STATUS_DIR = path.join(ROOT, 'sessions');
const TABLEAU_DIR = path.join(HOME, '.config', 'tableau-empty-extract');
const DISMISSED = path.join(ROOT, 'dismissed.json');
const WPN_DB = IS_WIN ? path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'Microsoft', 'Windows', 'Notifications', 'wpndatabase.db') : '';

let sqlite = null;
try { sqlite = require('node:sqlite'); } catch (e) { sqlite = null; }

const readJSON = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };
const listDir = d => { try { return fs.readdirSync(d); } catch (e) { return []; } };

const decodeXml = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');

/** A readable app name from a Windows AppUserModelID / handler id. */
function winAppName(id) {
  const known = { 'Microsoft.Office.OUTLOOK.EXE.15': 'Outlook', 'MSTeams': 'Teams', 'com.squirrel.Teams.Teams': 'Teams',
    'com.squirrel.slack.slack': 'Slack', 'Windows.Defender.SecurityCenter': 'Windows Security', 'Microsoft.WindowsStore': 'Microsoft Store' };
  if (known[id]) return known[id];
  let s = id.split('!')[0];
  if (/[\\/]/.test(s)) s = s.split(/[\\/]/).pop().replace(/\.exe$/i, '');
  s = s.replace(/_[a-z0-9]{13}$/i, '');                        // package family suffix
  const parts = s.split('.').filter(p => !/^(com|microsoft|windows|exe|\d+|squirrel|app|desktop)$/i.test(p));
  const n = parts.pop() || s;
  return n.charAt(0).toUpperCase() + n.slice(1);
}

class NotificationHub {
  constructor(opts = {}) {
    this.skip = new Set(opts.skipApps || []);
    this.dismissed = readJSON(DISMISSED) || {};
    this.macAccess = true;      // the page shows a "grant access" card when false (macOS only)
  }

  dismiss(ids) {
    const now = Date.now() / 1000;
    ids.forEach(id => { this.dismissed[id] = now; });
    for (const k of Object.keys(this.dismissed)) if (now - this.dismissed[k] > 3 * 86400) delete this.dismissed[k];
    try { fs.mkdirSync(ROOT, { recursive: true }); fs.writeFileSync(DISMISSED, JSON.stringify(this.dismissed)); } catch (e) {}
  }

  collect(ownSession) {
    let items = [...this.osNotifications(), ...this.tableauRefreshes(), ...this.claudeSessions(ownSession)];
    items = items.filter(i => this.dismissed[i.id] == null);
    items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return items;
  }

  // ---------- Windows toasts ----------
  osNotifications() {
    if (!IS_WIN || !sqlite || !fs.existsSync(WPN_DB)) return [];
    let db;
    try {
      db = new sqlite.DatabaseSync(WPN_DB, { readOnly: true });
      // ArrivalTime is a FILETIME (100 ns ticks since 1601)
      const since = BigInt(Math.floor((Date.now() / 1000 - 86400 + 11644473600) * 1e7));
      const stmt = db.prepare(
        "select n.Id as id, h.PrimaryId as app, n.Payload as payload, n.ArrivalTime as at from Notification n " +
        "join NotificationHandler h on h.RecordId = n.HandlerId where n.Type = 'toast' and n.ArrivalTime > ? " +
        "order by n.ArrivalTime desc limit 80");
      stmt.setReadBigInts(true);           // FILETIMEs don't fit in a JS number
      const rows = stmt.all(since);
      const out = [];
      for (const r of rows) {
        const appId = String(r.app || '');
        if ([...this.skip].some(s => appId.toLowerCase().includes(s.toLowerCase()))) continue;
        const xml = Buffer.isBuffer(r.payload) || r.payload instanceof Uint8Array ? Buffer.from(r.payload).toString('utf8') : String(r.payload || '');
        const texts = [...xml.matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/g)].map(m => decodeXml(m[1]).trim()).filter(Boolean);
        if (!texts.length) continue;
        const ts = Number(BigInt(r.at) / 10000000n) - 11644473600;
        out.push({ id: 'win:' + r.id, kind: 'mac', bundle: appId, app: winAppName(appId), icon: '',
          title: texts[0], sub: texts.length > 2 ? texts[1] : '', body: (texts.length > 2 ? texts.slice(2) : texts.slice(1)).join(' ').slice(0, 220), ts });
      }
      return out;
    } catch (e) {
      return [];
    } finally {
      try { db && db.close(); } catch (e) {}
    }
  }

  // ---------- Tableau refresh tracker ----------
  tableauRefreshes() {
    const now = Date.now() / 1000, out = [];
    for (const f of listDir(TABLEAU_DIR)) {
      if (!f.startsWith('status_') || !f.endsWith('.json')) continue;
      const p = path.join(TABLEAU_DIR, f);
      let m; try { m = fs.statSync(p).mtimeMs / 1000; } catch (e) { continue; }
      if (now - m >= 86400) continue;
      const o = readJSON(p); if (!o || typeof o !== 'object') continue;
      const state = o.state || 'running';
      const lastPoll = typeof o.last_poll_epoch === 'number' ? o.last_poll_epoch : m;
      if (state === 'running' && now - lastPoll > 6 * 3600) continue;
      const key = f.replace(/\.json$/, '');
      o.id = `tab:${key}:${state}`;
      o.kind = 'tableau';
      o.ts = state === 'running' ? (o.start_epoch || m) : m;
      o.stale = state === 'running' && now - lastPoll > 300;
      out.push(o);
    }
    return out;
  }

  // ---------- Claude sessions ----------
  claudeSessions(ownSession) {
    const now = Date.now() / 1000, out = [];
    for (const f of listDir(STATUS_DIR)) {
      if (!f.endsWith('.json')) continue;
      const o = readJSON(path.join(STATUS_DIR, f));
      if (!o || o.own === true) continue;
      const sid = o.session_id || f;
      if (sid === ownSession) continue;
      const state = o.state || '', ts = o.ts || 0;
      if (!['waiting', 'done', 'error'].includes(state) || now - ts >= 12 * 3600) continue;
      const folder = path.basename(o.cwd || '');
      const body = String(o.reply || o.text || '').slice(0, 220);
      out.push({ id: `cl:${sid}:${state}:${Math.floor(ts)}`, kind: 'claude', sid, state,
        title: 'Claude · ' + (folder || 'session'), body, app: o.app || '', ts });
    }
    return out;
  }
}

module.exports = { NotificationHub, STATUS_DIR, ROOT };
