// Real-model trial inside a real VS Code window: a local Ollama model drives the real chat
// panel in every mode, with real engines (Python kernel, Views panel, encoders, eSpeak).
// Run via: node test/vscode/runSmoke.js --real qwen3.5:4b   (Ollama must be running)
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const vscode = require('vscode');

exports.run = async function () {
  const model = process.env.OMNI_REAL_MODEL;
  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const repo = process.env.OMNI_AGENT_REPO;
  await vscode.extensions.getExtension('omni-agent-dev.omni-agent').activate();
  const cfg = vscode.workspace.getConfiguration('omniAgent');
  await cfg.update('providers', [{ id: 'real', label: `Ollama ${model}`, kind: 'ollama', baseUrl: 'http://localhost:11434', model, local: true, toolMode: 'auto', contextWindow: 16384 }], vscode.ConfigurationTarget.Global);
  await cfg.update('activeProvider', 'real', vscode.ConfigurationTarget.Global);
  await cfg.update('autoApprove', { readFiles: true, writeFiles: true, runCommands: true, mcpTools: true, mediaGeneration: true }, vscode.ConfigurationTarget.Global);
  await cfg.update('engines', [{ id: 'espeak', label: 'eSpeak NG', kind: 'command', capabilities: ['tts'], command: 'espeak-ng', args: ['-v', 'en-us', '-w', '{{output}}', '-f', '{{text_file}}'], outputExt: 'wav', local: true }], vscode.ConfigurationTarget.Global);

  // Workspace fixtures
  fs.mkdirSync(path.join(ws, 'data'), { recursive: true });
  fs.copyFileSync(path.join(repo, 'test', 'fixtures', 'data', 'sales_messy.csv'), path.join(ws, 'data', 'sales.csv'));
  fs.writeFileSync(path.join(ws, 'data', 'orders.csv'), 'region,product,units,unit_price\nNorth,Widget,10,2.5\nSouth,Gadget,3,120\nEast,Gizmo,7,15\nWest,Widget,12,2.5\nNorth,Gadget,2,120\nEast,Gadget,4,120\n');
  const { encodePng } = require(path.join(repo, 'out-test', 'src', 'core', 'media', 'png.js'));
  fs.writeFileSync(path.join(ws, 'logo.png'), encodePng(64, 64, (x, y) => { const d = Math.hypot(x - 32, y - 32); return d < 20 ? [240, 240, 240] : [30, 30, 30]; }));

  const scenarios = [
    { mode: 'code', prompt: 'Fix the bug in src/greet.js.', check: () => /"Hello " \+ name/.test(fs.readFileSync(path.join(ws, 'src', 'greet.js'), 'utf8')) },
    { mode: 'data', prompt: 'Use run_python with pandas to load data/orders.csv and tell me the total units per region.', check: (ev) => ev.some((e) => e.type === 'toolResult' && e.ok && /North|South|East|West/.test(e.output)) },
    { mode: 'data', prompt: 'Clean data/sales.csv (duplicates, inconsistent region names, dates, numbers) and save it as data/clean.csv.', check: () => fs.existsSync(path.join(ws, 'data', 'clean.csv')) },
    { mode: 'viz', prompt: 'Create a bar chart of total units per product from data/orders.csv.', check: (ev) => ev.some((e) => e.type === 'toolCall' && /^(quick_chart|create_chart)$/.test(e.name)) && ev.some((e) => e.type === 'toolResult' && e.ok && /Rendered/.test(e.output)) },
    { mode: 'viz', prompt: 'Draw a flowchart of a user logging in: enter password, check it, success goes to home, failure shows an error.', check: (ev) => ev.some((e) => e.type === 'toolResult' && e.ok && /Rendered diagram/.test(e.output)) },
    { mode: 'ads', prompt: 'Create a 3-slide Instagram carousel (portrait) for "Brew & Co" coffee with 20% off code FRESH20. Use brand colours #0b3d91 and #1971c2.', check: (ev) => ev.some((e) => e.type === 'toolResult' && e.ok && /Created \d slides/.test(e.output)) },
    { mode: 'ads', prompt: 'Make a short vertical video ad (2 scenes) for "Brew & Co": scene 1 "Fresh coffee", scene 2 "20% off — code FRESH20".', check: (ev) => ev.some((e) => e.type === 'toolResult' && e.ok && /Rendered .*\.(webm|mkv)/.test(e.output)) },
    { mode: '3d', prompt: 'Turn logo.png into a 3D relief model.', check: (ev) => ev.some((e) => e.type === 'toolResult' && e.ok && /\.glb/.test(e.output)) },
    { mode: 'voice', prompt: 'Read this aloud as a voiceover and save it: "Welcome to Brew and Co, where every cup is roasted fresh."', check: (ev) => ev.some((e) => e.type === 'toolResult' && e.ok && /Saved .*\.wav/.test(e.output)) },
  ];

  const report = [];
  const only = process.env.OMNI_REAL_ONLY ? new RegExp(process.env.OMNI_REAL_ONLY, 'i') : undefined; // e.g. "carousel"
  for (const s of scenarios.filter((x) => !only || only.test(x.prompt))) {
    await vscode.commands.executeCommand('omniAgent.newChat');
    const t0 = Date.now();
    let events = [];
    let err;
    try {
      events = await vscode.commands.executeCommand('omniAgent._testChatTurn', s.prompt, s.mode);
    } catch (e) {
      err = e.message;
    }
    const tools = events.filter((e) => e.type === 'toolCall').map((e) => e.name);
    const results = events.filter((e) => e.type === 'toolResult').map((e) => (e.ok ? 'ok' : 'ERR'));
    const problems = events.filter((e) => e.type === 'error' || e.type === 'notice').map((e) => (e.message || e.text).slice(0, 160));
    let pass = false;
    try { pass = !!s.check(events); } catch { pass = false; }
    const errOutputs = events.filter((e) => e.type === 'toolResult' && !e.ok).map((e) => e.output.slice(0, only ? 2000 : 200).replace(/\s+/g, ' '));
    report.push(`${pass ? 'PASS' : 'FAIL'} [${s.mode}] ${s.prompt.slice(0, 60)}… (${Math.round((Date.now() - t0) / 1000)}s)\n     tools: ${tools.map((t, i) => `${t}:${results[i] ?? '?'}`).join(' → ') || 'none'}${problems.length ? `\n     notices/errors: ${problems.join(' | ')}` : ''}${errOutputs.length ? `\n     tool errors: ${errOutputs.join(' | ')}` : ''}${err ? `\n     exception: ${err}` : ''}${pass ? '' : `\n     final reply: ${events.filter((e) => e.type === 'delta').map((e) => e.text).join('').slice(-400).replace(/\s+/g, ' ')}`}`);
  }
  await cfg.update('autoApprove', undefined, vscode.ConfigurationTarget.Global);
  console.log('\n===== OMNI AGENT REAL-MODEL TRIAL (' + model + ') =====\n' + report.join('\n') + '\n============================');
  assert.ok(true);
};
