// Runs smoke.js inside a real VS Code window with an isolated profile and a throwaway workspace.
// Uses the locally installed VS Code when found (fast), otherwise downloads one with
// @vscode/test-electron (CI). Set VSCODE_EXE to force a specific build.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-smoke-'));
// A throwaway workspace so the chat test never writes into the repository.
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
fs.writeFileSync(path.join(workspace, 'src', 'greet.js'), ['function greet(name) {', '  return "Hello " + nme;', '}', 'module.exports = { greet };', ''].join('\n'));

// --restricted: open the workspace untrusted (Restricted Mode) to test the security boundary.
const restricted = process.argv.includes('--restricted');
const flags = ['--disable-extensions', '--skip-welcome', '--skip-release-notes', ...(restricted ? [] : ['--disable-workspace-trust'])];
const env = { OMNI_AGENT_TEST: '1', OMNI_AGENT_REPO: root, ...(restricted ? { OMNI_RESTRICTED: '1' } : {}) };
const extensionTestsPath = path.join(__dirname, 'smoke.js');

function localVsCode() {
  const candidates = [
    process.env.VSCODE_EXE,
    process.platform === 'win32' && path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
    process.platform === 'win32' && path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft VS Code', 'Code.exe'),
    process.platform === 'darwin' && '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    process.platform === 'linux' && '/usr/share/code/code',
  ].filter(Boolean);
  return process.env.CI && !process.env.VSCODE_EXE ? undefined : candidates.find((p) => fs.existsSync(p));
}

async function main() {
  const exe = localVsCode();
  if (exe) {
    const r = spawnSync(exe, [
      `--extensionDevelopmentPath=${root}`,
      `--extensionTestsPath=${extensionTestsPath}`,
      `--user-data-dir=${path.join(tmp, 'user')}`,
      `--extensions-dir=${path.join(tmp, 'ext')}`,
      ...flags,
      workspace,
    ], { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, ...env } });
    return r.status ?? 1;
  }
  const { runTests } = require('@vscode/test-electron');
  console.log('No local VS Code found; downloading VS Code stable for the test…');
  await runTests({ extensionDevelopmentPath: root, extensionTestsPath, launchArgs: [...flags, workspace], extensionTestsEnv: env });
  return 0;
}

main().then((code) => process.exit(code), (err) => {
  console.error(err);
  process.exit(1);
});
