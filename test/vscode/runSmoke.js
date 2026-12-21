// Runs smoke.js inside a real VS Code window with an isolated profile and a throwaway workspace.
// Uses the locally installed VS Code when found (fast), otherwise downloads one with
// @vscode/test-electron (CI). Set VSCODE_EXE to force a specific build.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
// --vsix <file>: test the packaged extension exactly as users install it (not the source folder).
const vsixArg = process.argv.indexOf('--vsix');
let extensionPath = root;
if (vsixArg > 0) {
  const vsix = path.resolve(process.argv[vsixArg + 1]);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-vsix-'));
  const py = process.platform === 'win32' ? 'python' : 'python3';
  const r = spawnSync(py, ['-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', vsix, out], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('could not unpack ' + vsix);
  extensionPath = path.join(out, 'extension');
  console.log('Testing packaged extension from', extensionPath);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-smoke-'));
// A throwaway workspace so the chat test never writes into the repository.
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
fs.writeFileSync(path.join(workspace, 'src', 'greet.js'), ['function greet(name) {', '  return "Hello " + nme;', '}', 'module.exports = { greet };', ''].join('\n'));

// --restricted: open the workspace untrusted (Restricted Mode) to test the security boundary.
const restricted = process.argv.includes('--restricted');
// Same defaults as @vscode/test-electron (sandbox flags are needed on CI Linux), except workspace trust.
const flags = ['--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-updates', '--no-cached-data', '--disable-gpu-sandbox', ...(process.env.CI ? ['--no-sandbox'] : []), ...(restricted ? [] : ['--disable-workspace-trust'])];
// --real <ollama model>: real-model trial in every mode (local Ollama + local engines only).
const realArg = process.argv.indexOf('--real');
const realModel = realArg > 0 ? process.argv[realArg + 1] : undefined;
const env = { OMNI_AGENT_TEST: '1', OMNI_AGENT_REPO: root, ...(restricted ? { OMNI_RESTRICTED: '1' } : {}), ...(realModel ? { OMNI_REAL_MODEL: realModel, OMNI_REAL_ONLY: process.env.OMNI_REAL_ONLY ?? '' } : {}) };
const extensionTestsPath = path.join(__dirname, realModel ? 'realModel.js' : 'smoke.js');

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
  let exe = localVsCode();
  if (!exe) {
    // Download VS Code but launch it ourselves: @vscode/test-electron's runTests always adds
    // --disable-workspace-trust, which would make the Restricted Mode run silently trusted.
    const { downloadAndUnzipVSCode } = require('@vscode/test-electron');
    console.log('No local VS Code found; downloading VS Code stable for the test…');
    exe = await downloadAndUnzipVSCode('stable');
  }
  {
    const r = spawnSync(exe, [
      `--extensionDevelopmentPath=${extensionPath}`,
      `--extensionTestsPath=${extensionTestsPath}`,
      `--user-data-dir=${path.join(tmp, 'user')}`,
      `--extensions-dir=${path.join(tmp, 'ext')}`,
      ...flags,
      workspace,
    ], { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, ...env } });
    return r.status ?? 1;
  }
}

main().then((code) => process.exit(code), (err) => {
  console.error(err);
  process.exit(1);
});
