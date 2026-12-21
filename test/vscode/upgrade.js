// Upgrade check, run twice on the same VS Code profile and workspace by runUpgrade.js:
//   OMNI_UPGRADE_PHASE=seed   → the OLD extension saves providers, engines, settings and a chat;
//   OMNI_UPGRADE_PHASE=verify → the NEW extension must load all of it and continue the old chat.
const assert = require('assert');
const http = require('http');
const vscode = require('vscode');

const PROVIDERS = (port) => [{ id: 'mock-up', label: 'Mock (from old version)', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1`, model: 'mock', local: true, toolMode: 'native', contextWindow: 16384 }];
const ENGINES = [{ id: 'old-sd', label: 'Old SD', kind: 'a1111', baseUrl: 'http://127.0.0.1:7860', local: true }];
const AUTO = { readFiles: true, writeFiles: false, runCommands: false, mcpTools: false, mediaGeneration: false };

/** OpenAI-compatible mock that answers every request with a short text reply. */
function mockModel(text) {
  const srv = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

async function run() {
  const phase = process.env.OMNI_UPGRADE_PHASE;
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push(`PASS ${name}`); } catch (e) { results.push(`FAIL ${name}: ${e && e.stack ? e.stack : e}`); }
  };
  const ext = vscode.extensions.getExtension('omni-agent-dev.omni-agent');
  await check(`extension ${ext && ext.packageJSON.version} activates`, async () => { await ext.activate(); assert.ok(ext.isActive); });
  const cfg = () => vscode.workspace.getConfiguration('omniAgent');

  if (phase === 'seed') {
    const srv = await mockModel('Answer from the old version.');
    try {
      await check('old version saves providers, engines and settings', async () => {
        await cfg().update('providers', PROVIDERS(srv.address().port), vscode.ConfigurationTarget.Global);
        await cfg().update('activeProvider', 'mock-up', vscode.ConfigurationTarget.Global);
        await cfg().update('engines', ENGINES, vscode.ConfigurationTarget.Global);
        await cfg().update('autoApprove', AUTO, vscode.ConfigurationTarget.Global);
        await cfg().update('maxSteps', 12, vscode.ConfigurationTarget.Global);
      });
      await check('old version saves a chat', async () => {
        const events = await vscode.commands.executeCommand('omniAgent._testChatTurn', 'First question, asked in the old version', 'code');
        assert.ok(events.some((e) => e.type === 'done'), JSON.stringify(events.find((e) => e.type === 'error')));
        const saved = await vscode.commands.executeCommand('omniAgent._testSavedChat');
        assert.ok(saved && saved.transcript.length >= 2);
        // VS Code keeps extension storage in memory during extension tests, so hand the exact
        // object this version saved to the next phase through a file.
        require('fs').writeFileSync(process.env.OMNI_UPGRADE_STATE, JSON.stringify(saved));
      });
    } finally { srv.close(); }
  } else {
    const srv = await mockModel('Answer from the new version.');
    try {
      await check('settings from the old version are kept', () => {
        assert.deepStrictEqual(cfg().get('providers').map((p) => p.id), ['mock-up']);
        assert.strictEqual(cfg().get('activeProvider'), 'mock-up');
        assert.deepStrictEqual(cfg().get('engines'), ENGINES);
        assert.deepStrictEqual(cfg().get('autoApprove'), AUTO);
        assert.strictEqual(cfg().get('maxSteps'), 12);
      });
      await check('chat saved by the old version is restored', async () => {
        const old = JSON.parse(require('fs').readFileSync(process.env.OMNI_UPGRADE_STATE, 'utf8'));
        await vscode.commands.executeCommand('omniAgent._testRestoreChat', old); // same code path as a window reload
        const saved = await vscode.commands.executeCommand('omniAgent._testSavedChat');
        assert.ok(saved, 'no saved chat');
        assert.deepStrictEqual(saved.transcript[0], { type: 'user', text: 'First question, asked in the old version' });
        assert.ok(saved.messages.some((m) => m.role === 'assistant' && String(m.content).includes('old version')));
      });
      await check('the old chat continues in the new version (old history goes to the model)', async () => {
        // The old base URL pointed at a mock that no longer exists; point the same provider at a live one.
        await cfg().update('providers', PROVIDERS(srv.address().port), vscode.ConfigurationTarget.Global);
        let body = '';
        srv.removeAllListeners('request');
        srv.on('request', (req, res) => {
          req.on('data', (d) => { body += d; });
          req.on('end', () => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Answer from the new version.' } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
            res.end('data: [DONE]\n\n');
          });
        });
        const events = await vscode.commands.executeCommand('omniAgent._testChatTurn', 'Second question, asked after the upgrade', 'code');
        assert.ok(events.some((e) => e.type === 'done'), JSON.stringify(events.find((e) => e.type === 'error')));
        assert.ok(body.includes('First question, asked in the old version'), 'old history was not sent to the model');
        const saved = await vscode.commands.executeCommand('omniAgent._testSavedChat');
        const users = saved.transcript.filter((x) => x.type === 'user').map((x) => x.text);
        assert.deepStrictEqual(users, ['First question, asked in the old version', 'Second question, asked after the upgrade']);
      });
    } finally { srv.close(); }
  }

  console.log(`\n===== OMNI AGENT UPGRADE (${phase}) =====\n` + results.join('\n') + '\n============================');
  if (results.some((r) => r.startsWith('FAIL'))) throw new Error('upgrade check failed');
}

module.exports = { run };
