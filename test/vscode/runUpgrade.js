// Upgrade test: an OLD build of the extension saves providers, engines, settings and a chat;
// then the NEW build opens the same VS Code profile and workspace and must keep all of it.
//   node test/vscode/runUpgrade.js --from <old .vsix or extension folder> [--to <new .vsix or folder>]
// --to defaults to this repository (build it first with `npm run build`).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { extensionFolder, vscodeExe, launch, makeWorkspace } = require('./vscodeRunner');

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const root = path.resolve(__dirname, '..', '..');
if (!arg('--from')) {
  console.error('usage: node test/vscode/runUpgrade.js --from <old .vsix or extension folder> [--to <new>]');
  process.exit(2);
}
const from = extensionFolder(arg('--from'));
const to = extensionFolder(arg('--to') ?? root);
const version = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
console.log(`Upgrade test: ${version(from)} → ${version(to)}`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-upgrade-'));
const workspace = makeWorkspace(tmp);
const testsPath = path.join(__dirname, 'upgrade.js');
const state = path.join(tmp, 'saved-chat.json');

(async () => {
  const exe = await vscodeExe();
  const seed = launch(exe, { extensionPath: from, testsPath, dirs: tmp, workspace, env: { OMNI_AGENT_TEST: '1', OMNI_UPGRADE_STATE: state, OMNI_UPGRADE_PHASE: 'seed' } });
  if (seed !== 0) return seed;
  return launch(exe, { extensionPath: to, testsPath, dirs: tmp, workspace, env: { OMNI_AGENT_TEST: '1', OMNI_UPGRADE_STATE: state, OMNI_UPGRADE_PHASE: 'verify' } });
})().then((code) => process.exit(code), (err) => {
  console.error(err);
  process.exit(1);
});
