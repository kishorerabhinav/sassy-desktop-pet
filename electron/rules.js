// Safety rules: Sassy answers routine permission prompts for you, from your own rules.
// File: ~/.claude-pet/rules.json   Log: ~/.claude-pet/decisions.jsonl
//   "Tool"               any use of the tool
//   "Tool(pattern)"      pattern is a glob (* = anything) against the command (Bash), the path (Read/Edit/Write/
//                        Grep/Glob...) or the URL (WebFetch). {project} = the session's folder.
//   "mcp__server__*"     MCP tools by name
// Precedence: deny > ask > allow. No match = the normal approval card. Questions and plans are never automatic.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(os.homedir(), '.claude-pet');
const FILE = path.join(ROOT, 'rules.json');
const LOG = path.join(ROOT, 'decisions.jsonl');
const NEVER_AUTO = new Set(['AskUserQuestion', 'ExitPlanMode']);
const CHAIN = /&&|\|\||[;|`\n<>]|\$\(/;

const DEFAULTS = {
  enabled: true,
  allow: ['Read({project}/*)', 'Glob({project})', 'Glob({project}/*)', 'Grep({project})', 'Grep({project}/*)', 'LS({project})', 'LS({project}/*)',
    'Bash(git status*)', 'Bash(git diff*)', 'Bash(git log*)', 'Bash(git branch*)',
    'Bash(npm test*)', 'Bash(npm run test*)', 'Bash(npm run lint*)', 'Bash(pytest*)'],
  ask: ['Bash(git push*)', 'Bash(*--force*)', 'Bash(*sudo *)'],
  deny: ['Bash(rm -rf /*)', 'Bash(rm -rf ~*)', 'Bash(*format c:*)', 'Bash(*mkfs*)'],
};

let cache = null, cacheMtime = 0;
function load() {
  try {
    const st = fs.statSync(FILE);
    if (cache && st.mtimeMs === cacheMtime) return cache;
    cache = Object.assign({}, DEFAULTS, JSON.parse(fs.readFileSync(FILE, 'utf8')));
    cacheMtime = st.mtimeMs;
  } catch (e) {
    if (!fs.existsSync(FILE)) {
      try { fs.mkdirSync(ROOT, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(DEFAULTS, null, 2)); } catch (e2) {}
    }
    cache = cache || Object.assign({}, DEFAULTS);
  }
  return cache;
}
function setEnabled(on) {
  const r = Object.assign({}, load(), { enabled: !!on });
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(r, null, 2));
  cache = null;
}

const norm = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const globRe = g => new RegExp('^' + g.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'is');

function subject(tool, input, cwd) {
  input = input || {};
  if (tool === 'Bash' || tool === 'PowerShell') return { kind: 'cmd', v: String(input.command || '').trim() };
  if (tool === 'WebFetch') return { kind: 'url', v: String(input.url || '') };
  const p = input.file_path || input.notebook_path || input.path || (/(Grep|Glob|LS)$/.test(tool) ? cwd : '');
  // resolve "..": a path must not climb out of the project and still match {project}/*
  return { kind: 'path', v: p ? norm(path.resolve(cwd || '', String(p))) : '' };
}

function matches(rule, tool, input, cwd) {
  const m = String(rule).match(/^([^()]+?)(?:\((.*)\))?$/);
  if (!m) return false;
  if (!globRe(m[1].trim()).test(tool)) return false;
  if (m[2] == null) return true;
  const s = subject(tool, input, cwd);
  let pat = m[2];
  if (s.kind === 'path') pat = norm(pat.replace('{project}', norm(cwd)));
  return s.v !== '' && globRe(pat).test(s.v);
}

/** @returns {{decision: 'allow'|'deny'|'ask'|null, rule?: string}} */
function decide(tool, input, cwd) {
  const r = load();
  if (!r.enabled || NEVER_AUTO.has(tool)) return { decision: null };
  for (const d of ['deny', 'ask', 'allow']) {
    const hit = (r[d] || []).find(rule => matches(rule, tool, input, cwd));
    if (!hit) continue;
    // an allow rule never covers a chained or redirected command ("npm test && curl … | sh")
    if (d === 'allow' && subject(tool, input, cwd).kind === 'cmd' && CHAIN.test(String(input.command || ''))) return { decision: null };
    return { decision: d, rule: hit };
  }
  return { decision: null };
}

function record(entry) {
  try { fs.appendFileSync(LOG, JSON.stringify(Object.assign({ ts: Date.now() / 1000 }, entry)) + '\n'); } catch (e) {}
}

module.exports = { load, decide, record, setEnabled, FILE, LOG, DEFAULTS };
