// Launches the installed VS Code with an isolated profile and runs smoke.js inside it.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const exe = process.env.VSCODE_EXE || path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe');
if (!fs.existsSync(exe)) { console.error(`VS Code not found at ${exe}; set VSCODE_EXE.`); process.exit(2); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-smoke-'));
const r = spawnSync(exe, [
  '--extensionDevelopmentPath=' + root,
  '--extensionTestsPath=' + path.join(__dirname, 'smoke.js'),
  '--user-data-dir=' + path.join(tmp, 'user'),
  '--extensions-dir=' + path.join(tmp, 'ext'),
  '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust',
  root,
], { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } });
process.exit(r.status ?? 1);
