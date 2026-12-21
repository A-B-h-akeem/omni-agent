// Shared helpers for the VS Code test runners: find or download VS Code, unpack a .vsix, launch.
// Uses the locally installed VS Code when found (fast), otherwise downloads one with
// @vscode/test-electron (CI). Set VSCODE_EXE to force a specific build, or VSCODE_VERSION
// (e.g. 1.90.0, the oldest version package.json supports) to download and test that release.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

/** A .vsix is unpacked to a temp folder; a folder is used as is. Returns the extension folder. */
function extensionFolder(p) {
  const full = path.resolve(p);
  if (!full.endsWith('.vsix')) return full;
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-vsix-'));
  const py = process.platform === 'win32' ? 'python' : 'python3';
  const r = spawnSync(py, ['-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', full, out], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('could not unpack ' + full);
  console.log('Testing packaged extension from', path.join(out, 'extension'));
  return path.join(out, 'extension');
}

function localVsCode() {
  const candidates = [
    process.env.VSCODE_EXE,
    process.platform === 'win32' && path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
    process.platform === 'win32' && path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft VS Code', 'Code.exe'),
    process.platform === 'darwin' && '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    process.platform === 'linux' && '/usr/share/code/code',
  ].filter(Boolean);
  return (process.env.CI || process.env.VSCODE_VERSION) && !process.env.VSCODE_EXE ? undefined : candidates.find((p) => fs.existsSync(p));
}

async function vscodeExe() {
  const local = localVsCode();
  if (local) return local;
  // Download VS Code but launch it ourselves: @vscode/test-electron's runTests always adds
  // --disable-workspace-trust, which would make the Restricted Mode run silently trusted.
  const { downloadAndUnzipVSCode } = require('@vscode/test-electron');
  const version = process.env.VSCODE_VERSION || 'stable';
  console.log(`Downloading VS Code ${version} for the test…`);
  return downloadAndUnzipVSCode(version);
}

/** Runs one test file in a VS Code window; profile/extension dirs live under `dirs`. Returns the exit code. */
function launch(exe, { extensionPath, testsPath, dirs, workspace, restricted = false, env = {} }) {
  // Same defaults as @vscode/test-electron (sandbox flags are needed on CI Linux), except workspace trust.
  const flags = ['--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-updates', '--no-cached-data', '--disable-gpu-sandbox', ...(process.env.CI ? ['--no-sandbox'] : []), ...(restricted ? [] : ['--disable-workspace-trust'])];
  const r = spawnSync(exe, [
    `--extensionDevelopmentPath=${extensionPath}`,
    `--extensionTestsPath=${testsPath}`,
    `--user-data-dir=${path.join(dirs, 'user')}`,
    `--extensions-dir=${path.join(dirs, 'ext')}`,
    ...flags,
    workspace,
  ], { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, ...env } });
  return r.status ?? 1;
}

/** A throwaway workspace so tests never write into the repository. */
function makeWorkspace(tmp) {
  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'greet.js'), ['function greet(name) {', '  return "Hello " + nme;', '}', 'module.exports = { greet };', ''].join('\n'));
  return workspace;
}

module.exports = { extensionFolder, vscodeExe, launch, makeWorkspace };
