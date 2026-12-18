// Runs INSIDE a real VS Code extension host: node test/vscode/runSmoke.js
const assert = require('assert');
const http = require('http');
const vscode = require('vscode');

exports.run = async function () {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push(`PASS ${name}`); }
    catch (e) { results.push(`FAIL ${name}: ${e && e.message}`); }
  };

  const ext = vscode.extensions.getExtension('omni-agent-dev.omni-agent');
  await check('extension is installed', () => assert.ok(ext));
  await check('extension activates', async () => { await ext.activate(); assert.ok(ext.isActive); });

  await check('all commands registered', async () => {
    const all = await vscode.commands.getCommands(true);
    for (const c of ['newChat', 'addProvider', 'removeProvider', 'selectProvider', 'testProvider', 'setApiKey', 'reloadMcp', 'openSettings', 'showLog', 'showSampleViews', 'showSampleMedia', 'addEngine', 'testEngine', 'removeEngine', 'setEngineKey', 'runScorecard', 'showScorecard', 'selfTest']) {
      assert.ok(all.includes(`omniAgent.${c}`), `missing omniAgent.${c}`);
    }
  });

  await check('chat view opens', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.omniAgent');
    await new Promise((r) => setTimeout(r, 1500));
  });

  await check('settings schema present with safe defaults', () => {
    const cfg = vscode.workspace.getConfiguration('omniAgent');
    assert.deepStrictEqual(cfg.get('autoApprove'), { readFiles: true, writeFiles: false, runCommands: false, mcpTools: false, mediaGeneration: false });
    assert.strictEqual(cfg.get('privacyMode'), false);
    assert.strictEqual(cfg.get('maxSteps'), 25);
  });

  await check('provider can be saved to settings and read back', async () => {
    const srv = http.createServer((_q, s) => { s.writeHead(200, { 'content-type': 'application/json' }); s.end('{"data":[]}'); });
    await new Promise((r) => srv.listen(0, r));
    const cfg = vscode.workspace.getConfiguration('omniAgent');
    await cfg.update('providers', [{ id: 'smoke', label: 'Smoke', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, model: 'm', local: true }], vscode.ConfigurationTarget.Global);
    await cfg.update('activeProvider', 'smoke', vscode.ConfigurationTarget.Global);
    assert.strictEqual(vscode.workspace.getConfiguration('omniAgent').get('providers')[0].id, 'smoke');
    srv.close();
  });

  await check('MCP settings change reloads servers without errors', async () => {
    const path = require('path');
    const echo = path.join(process.env.OMNI_AGENT_REPO || path.resolve(__dirname, '..', '..'), 'out-test', 'test', 'fixtures', 'echoServer.js');
    await vscode.workspace.getConfiguration('omniAgent').update('mcpServers', { echo: { command: process.execPath.includes('Code') ? 'node' : process.execPath, args: [echo] } }, vscode.ConfigurationTarget.Global);
    await new Promise((r) => setTimeout(r, 4000));
    await vscode.commands.executeCommand('omniAgent.showLog');
  });

  await check('Views panel renders a Vega-Lite chart, a Mermaid diagram and a table in a real webview', async () => {
    const r = await vscode.commands.executeCommand('omniAgent.showSampleViews');
    results.push(`     views result: ${JSON.stringify(r)}`);
    assert.ok(r.chart.ok && r.chart.svg, 'chart: ' + r.chart.error);
    assert.ok(r.diagram.ok && r.diagram.svg, 'diagram: ' + r.diagram.error);
    assert.ok(r.table.ok, 'table: ' + r.table.error);
    await new Promise((res) => setTimeout(res, 1500));
  });

  await check('Media views in a real webview: carousel → PNG, 3D relief in model-viewer, recorded video with audio, audio player', async () => {
    const r = await vscode.commands.executeCommand('omniAgent.showSampleMedia');
    results.push(`     media result: ${JSON.stringify(r)}`);
    assert.ok(r.carousel.ok && r.carousel.slides === 3, 'carousel: ' + r.carousel.error);
    assert.ok(r.model.ok, 'model: ' + r.model.error);
    assert.ok(r.video.ok, 'video: ' + r.video.error);
    assert.ok(r.audio.ok, 'audio: ' + r.audio.error);
  });

  await check('Full chat turn through the real chat panel code: model → read_file → edit_file (auto-approved) → answer', async () => {
    const path = require('path');
    const fsx = require('fs');
    let n = 0;
    const replies = [
      { tool: { name: 'read_file', args: { path: 'src/greet.js' } } },
      { tool: { name: 'edit_file', args: { path: 'src/greet.js', old_string: '"Hello " + nme', new_string: '"Hello " + name' } } },
      { text: 'Fixed the typo in greet.js.' },
    ];
    const srv = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        const r = replies[Math.min(n++, replies.length - 1)];
        const delta = r.tool
          ? { tool_calls: [{ index: 0, id: `c${n}`, type: 'function', function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } }] }
          : { content: r.text };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: r.tool ? 'tool_calls' : 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const cfg = vscode.workspace.getConfiguration('omniAgent');
    await cfg.update('providers', [{ id: 'mock-e2e', label: 'Mock', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, model: 'mock', local: true, toolMode: 'native' }], vscode.ConfigurationTarget.Global);
    await cfg.update('activeProvider', 'mock-e2e', vscode.ConfigurationTarget.Global);
    await cfg.update('autoApprove', { readFiles: true, writeFiles: true, runCommands: false, mcpTools: false, mediaGeneration: false }, vscode.ConfigurationTarget.Global);
    try {
      const events = await vscode.commands.executeCommand('omniAgent._testChatTurn', 'Fix the bug in src/greet.js', 'code');
      results.push(`     chat events: ${events.map((e) => e.type).join(' ')}`);
      assert.ok(events.some((e) => e.type === 'done'), 'turn finished: ' + JSON.stringify(events.find((e) => e.type === 'error')));
      assert.deepStrictEqual(events.filter((e) => e.type === 'toolResult').map((e) => e.ok), [true, true]);
      const file = fsx.readFileSync(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, 'src', 'greet.js'), 'utf8');
      assert.ok(file.includes('"Hello " + name'), file);
      assert.ok(events.some((e) => e.type === 'delta' && e.text.includes('Fixed the typo')));
      const done = events.find((e) => e.type === 'done');
      assert.strictEqual(done.stats.toolCalls, 2);
    } finally {
      srv.close();
      await cfg.update('autoApprove', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  console.log('\n===== OMNI AGENT SMOKE =====\n' + results.join('\n') + '\n============================');
  if (results.some((r) => r.startsWith('FAIL'))) throw new Error('smoke test failed');
};
