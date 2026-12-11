// npm run hooks:dry | hooks:install | hooks:uninstall: finds Python 3 and runs hooks/install-hooks.py.
'use strict';
const { spawnSync } = require('child_process');
const path = require('path');

const script = path.join(__dirname, '..', 'hooks', 'install-hooks.py');
const cands = process.platform === 'win32' ? [['py', ['-3']], ['python', []], ['python3', []]] : [['python3', []], ['python', []]];
for (const [cmd, pre] of cands) {
  const probe = spawnSync(cmd, [...pre, '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 7) else 1)'], { windowsHide: true });
  if (probe.status !== 0) continue;
  const r = spawnSync(cmd, [...pre, '-I', script, ...process.argv.slice(2)], { stdio: 'inherit', env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }) });
  process.exit(r.status == null ? 1 : r.status);
}
console.error('Python 3 is needed for terminal-session tracking. Install it from python.org (or the Microsoft Store) and try again.');
process.exit(1);
