// "Plan my day with Sassy": your buddy reads your email, chat threads and calendar through the connectors your
// Claude Code already has (Gmail / Outlook, Slack / Teams, Google Calendar / Outlook calendar) and drafts a plan.
// Read-only by instruction: it never sends, replies, accepts or changes anything.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DIR = path.join(os.homedir(), '.claude-pet', 'briefs');
// local calendar date (toISOString would give UTC: the wrong day early in the morning east of Greenwich)
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function prompt(now = new Date()) {
  const day = now.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `You're Sassy, my buddy who's always there for me. Help me get ready for today, ${day} (${tz}).

Use whatever connectors you have for email (Gmail or Outlook), chat (Slack or Teams) and calendar (Google Calendar or Outlook). READ ONLY: never send, reply, react, accept, decline or change anything.

1. **Today's calendar**: meetings with times, who's in them, what I should prepare. Flag clashes and back-to-backs.
2. **Email (last 24 h)**: what needs a reply from me (who, what, by when), each with a one-line draft reply I can copy. Skip newsletters and automated notifications.
3. **Slack / Teams**: threads where I'm mentioned or someone is waiting on me, with a link if you have one.
4. **My plan for today**: my top 3 priorities, a time-blocked schedule around the meetings with at least one focus block, and what can safely wait.
5. **One kind nudge**: a short, warm line to start the day.

Keep it short and scannable, in markdown with headings. If a connector is missing, list which ones to add (claude.ai → Settings → Connectors) and still plan with what you have.`;
}

/** Runs the brief headlessly (scheduled mode) and saves it. Resolves with {file, text} or rejects with an error. */
function runHeadless({ claude, env, cwd, mode }) {
  return new Promise((resolve, reject) => {
    const args = ['-p', prompt(), '--output-format', 'text'];
    if (mode && mode !== 'default') args.push('--permission-mode', mode);
    const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(claude);
    const p = spawn(viaShell ? `"${claude}"` : claude, args, { cwd, env, windowsHide: true, shell: viaShell });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err = (err + d).slice(-3000); });
    p.on('error', reject);
    const timer = setTimeout(() => { try { p.kill(); } catch (e) {} }, 10 * 60 * 1000);
    p.on('exit', code => {
      clearTimeout(timer);
      if (code !== 0 || !out.trim()) return reject(new Error(err.trim() || 'claude exited with code ' + code));
      fs.mkdirSync(DIR, { recursive: true });
      const file = path.join(DIR, localDay() + '.md');
      fs.writeFileSync(file, out);
      resolve({ file, text: out });
    });
  });
}

const todayFile = () => path.join(DIR, localDay() + '.md');

module.exports = { prompt, runHeadless, todayFile, DIR };
