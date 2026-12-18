// Launches the installed VS Code with an isolated profile and runs smoke.js inside it.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const exe = process.env.VSCODE_EXE || path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe');
if (!fs.existsSync(exe)) { console.error(`VS Code not found at ${exe}; set VSCODE_EXE.`); process.exit(2); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-smoke-'));
// A throwaway workspace so the chat test never writes into the repository.
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
fs.writeFileSync(path.join(workspace, 'src', 'greet.js'), ['function greet(name) {', '  return "Hello " + nme;', '}', 'module.exports = { greet };', ''].join(String.fromCharCode(10)));
const r = spawnSync(exe, [
  '--extensionDevelopmentPath=' + root,
  '--extensionTestsPath=' + path.join(__dirname, 'smoke.js'),
  '--user-data-dir=' + path.join(tmp, 'user'),
  '--extensions-dir=' + path.join(tmp, 'ext'),
  '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust',
  workspace,
], { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, OMNI_AGENT_TEST: '1', OMNI_AGENT_REPO: root } });
process.exit(r.status ?? 1);
