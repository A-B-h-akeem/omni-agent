// Runs smoke.js inside a real VS Code window with an isolated profile and a throwaway workspace.
// Options: --vsix <file> (test the packaged extension), --restricted (untrusted workspace),
// --real <ollama model> (real local-model trial). VS Code selection: see vscodeRunner.js.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { extensionFolder, vscodeExe, launch, makeWorkspace } = require('./vscodeRunner');

const root = path.resolve(__dirname, '..', '..');
// --vsix <file>: test the packaged extension exactly as users install it (not the source folder).
const vsixArg = process.argv.indexOf('--vsix');
const extensionPath = vsixArg > 0 ? extensionFolder(process.argv[vsixArg + 1]) : root;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-smoke-'));
const workspace = makeWorkspace(tmp);

// --restricted: open the workspace untrusted (Restricted Mode) to test the security boundary.
const restricted = process.argv.includes('--restricted');
// --real <ollama model>: real-model trial in every mode (local Ollama + local engines only).
const realArg = process.argv.indexOf('--real');
const realModel = realArg > 0 ? process.argv[realArg + 1] : undefined;
const env = { OMNI_AGENT_TEST: '1', OMNI_AGENT_REPO: root, ...(restricted ? { OMNI_RESTRICTED: '1' } : {}), ...(realModel ? { OMNI_REAL_MODEL: realModel, OMNI_REAL_ONLY: process.env.OMNI_REAL_ONLY ?? '' } : {}) };
const testsPath = path.join(__dirname, realModel ? 'realModel.js' : 'smoke.js');

vscodeExe()
  .then((exe) => launch(exe, { extensionPath, testsPath, dirs: tmp, workspace, restricted, env }))
  .then((code) => process.exit(code), (err) => {
    console.error(err);
    process.exit(1);
  });
