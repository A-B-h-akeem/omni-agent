import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { Agent, trimHistory } from '../src/core/agent';
import { ApprovalRequest, applyEdit, createWorkspaceTools, globToRegExp, ToolHost } from '../src/core/tools/workspaceTools';
import { ChatRequest, ChatResult, LLMProvider, ProviderConfig, ProviderError, StreamEvent } from '../src/core/types';

/** A fake model that replays scripted replies and records what it was sent. */
class ScriptedProvider implements LLMProvider {
  requests: ChatRequest[] = [];
  constructor(private script: ((req: ChatRequest) => ChatResult | Promise<ChatResult>)[]) {}
  async chat(req: ChatRequest, onEvent?: (e: StreamEvent) => void): Promise<ChatResult> {
    this.requests.push(req);
    const step = this.script[Math.min(this.requests.length - 1, this.script.length - 1)];
    const r = await step(req);
    if (r.content) onEvent?.({ type: 'text', text: r.content });
    return r;
  }
  async listModels() {
    return [];
  }
}

const cfg: ProviderConfig = { id: 'fake', kind: 'openai-compatible', baseUrl: 'x', model: 'fake', local: true, toolMode: 'auto' };

async function tempWorkspace(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-agent-test-'));
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), content);
  }
  return dir;
}

function host(root: string, approveAll: boolean, log: ApprovalRequest[] = []): ToolHost {
  return {
    root,
    isAutoApproved: () => false,
    approve: async (req) => {
      log.push(req);
      return approveAll;
    },
  };
}

test('agent loop: read → edit → answer, with approval and stats', async () => {
  const root = await tempWorkspace({ 'src/math.py': 'def add(a, b):\n    return a - b\n' });
  const approvals: ApprovalRequest[] = [];
  const provider = new ScriptedProvider([
    () => ({ content: 'Reading.', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"src/math.py"}' }] }),
    (req) => {
      const toolMsg = req.messages.find((m) => m.role === 'tool');
      assert.match(toolMsg!.content, /2\|\s+return a - b/);
      return { content: '', toolCalls: [{ id: 'c2', name: 'edit_file', arguments: JSON.stringify({ path: 'src/math.py', old_string: 'a - b', new_string: 'a + b' }) }] };
    },
    () => ({ content: 'Fixed the bug in add().', toolCalls: [], usage: { inputTokens: 50, outputTokens: 10 } }),
  ]);
  const agent = new Agent();
  const events: string[] = [];
  const stats = await agent.run(
    'fix add',
    { provider, config: cfg, tools: createWorkspaceTools(host(root, true, approvals), 'code'), systemPrompt: 'sys', maxSteps: 10 },
    { onToolCall: (c) => events.push(`call:${c.name}`), onToolResult: (c, r) => events.push(`result:${c.name}:${r.ok}`) },
  );

  assert.equal(await fs.readFile(path.join(root, 'src/math.py'), 'utf8'), 'def add(a, b):\n    return a + b\n');
  assert.deepEqual(events, ['call:read_file', 'result:read_file:true', 'call:edit_file', 'result:edit_file:true']);
  assert.equal(approvals.length, 1, 'only the edit needs approval');
  assert.equal(approvals[0].kind, 'write');
  assert.match(approvals[0].newContent!, /a \+ b/);
  assert.equal(stats.steps, 3);
  assert.equal(stats.toolCalls, 2);
  assert.equal(stats.toolErrors, 0);
  assert.equal(stats.stoppedReason, 'done');
  assert.equal(stats.toolMode, 'native');
  assert.deepEqual(agent.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
  assert.equal(provider.requests[0].messages[0].role, 'system');
  assert.ok(provider.requests[0].tools!.some((t) => t.name === 'run_command'));
});

test('rejected write leaves the file untouched and tells the model', async () => {
  const root = await tempWorkspace({ 'a.txt': 'old' });
  const provider = new ScriptedProvider([
    () => ({ content: '', toolCalls: [{ id: 'c1', name: 'write_file', arguments: '{"path":"a.txt","content":"new"}' }] }),
    (req) => {
      assert.match(req.messages.at(-1)!.content, /rejected/);
      return { content: 'OK, I will not change it.', toolCalls: [] };
    },
  ]);
  const stats = await new Agent().run('x', {
    provider, config: cfg, tools: createWorkspaceTools(host(root, false), 'code'), systemPrompt: 's', maxSteps: 5,
  });
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'old');
  assert.equal(stats.toolErrors, 1);
});

test('auto tool mode falls back to prompt protocol when the server rejects tools', async () => {
  const root = await tempWorkspace({ 'notes.md': 'hello' });
  const provider = new ScriptedProvider([
    (req) => {
      assert.ok(req.tools, 'first attempt uses native tools');
      throw new ProviderError('HTTP 400: model does not support tools', 400);
    },
    (req) => {
      assert.equal(req.tools, undefined);
      assert.match(req.messages[0].content, /<tool_call>/, 'tools described in system prompt');
      return { content: 'Checking.\n<tool_call>{"name":"read_file","arguments":{"path":"notes.md"}}</tool_call>', toolCalls: [] };
    },
    (req) => {
      assert.equal(req.tools, undefined);
      const last = req.messages.at(-1)!;
      assert.equal(last.role, 'user');
      assert.match(last.content, /<tool_result name="read_file">[\s\S]*hello/);
      return { content: 'The file says hello.', toolCalls: [] };
    },
  ]);
  const notices: string[] = [];
  let visible = '';
  const stats = await new Agent().run(
    'what is in notes.md',
    { provider, config: cfg, tools: createWorkspaceTools(host(root, true), 'ask'), systemPrompt: 's', maxSteps: 5 },
    { onNotice: (n) => notices.push(n), onText: (t) => (visible += t) },
  );
  assert.equal(stats.toolMode, 'prompt');
  assert.equal(stats.toolCalls, 1);
  assert.equal(notices.length, 1);
  assert.ok(!visible.includes('tool_call'), 'raw tool syntax is hidden from the user');
});

test('ask mode has no write/command tools', () => {
  const names = createWorkspaceTools(host('/tmp', true), 'ask').specs().map((s) => s.name);
  assert.deepEqual(names.sort(), ['list_files', 'read_file', 'search_files']);
});

test('max steps stops a looping model', async () => {
  const root = await tempWorkspace({ 'a.txt': 'x' });
  const provider = new ScriptedProvider([() => ({ content: '', toolCalls: [{ id: 'c', name: 'list_files', arguments: '{}' }] })]);
  const stats = await new Agent().run('loop', {
    provider, config: cfg, tools: createWorkspaceTools(host(root, true), 'code'), systemPrompt: 's', maxSteps: 3,
  });
  assert.equal(stats.stoppedReason, 'max_steps');
  assert.equal(stats.toolCalls, 3);
});

test('abort stops the run cleanly', async () => {
  const ac = new AbortController();
  const provider = new ScriptedProvider([
    () => {
      ac.abort();
      const e = new Error('aborted');
      e.name = 'AbortError';
      throw e;
    },
  ]);
  const stats = await new Agent().run('x', {
    provider, config: cfg, tools: createWorkspaceTools(host('/tmp', true), 'code'), systemPrompt: 's', maxSteps: 3, signal: ac.signal,
  });
  assert.equal(stats.stoppedReason, 'aborted');
});

test('tools refuse paths outside the workspace', async () => {
  const root = await tempWorkspace({ 'a.txt': 'x' });
  const tools = createWorkspaceTools(host(root, true), 'code');
  const r = await tools.execute('read_file', JSON.stringify({ path: '../../etc/passwd' }), {});
  assert.equal(r.ok, false);
  assert.match(r.output, /outside the workspace/);
  const bad = await tools.execute('read_file', '{not json', {});
  assert.match(bad.output, /not valid JSON/);
});

test('search_files and list_files skip node_modules and honour globs', async () => {
  const root = await tempWorkspace({
    'src/app.ts': 'const TODO = 1;',
    'src/app.py': '# TODO later',
    'node_modules/lib/index.js': 'TODO',
  });
  const tools = createWorkspaceTools(host(root, true), 'code');
  const s = await tools.execute('search_files', JSON.stringify({ pattern: 'todo', file_glob: '*.py' }), {});
  assert.equal(s.output, 'src/app.py:1: # TODO later');
  const l = await tools.execute('list_files', JSON.stringify({ recursive: true }), {});
  assert.equal(l.output, 'src/app.py\nsrc/app.ts');
});

test('run_command captures output and exit code', async () => {
  const root = await tempWorkspace({});
  const tools = createWorkspaceTools(host(root, true), 'code');
  const r = await tools.execute('run_command', JSON.stringify({ command: 'node -e "console.log(6*7); process.exit(3)"' }), {});
  assert.equal(r.ok, true);
  assert.match(r.output, /Exit code: 3/);
  assert.match(r.output, /42/);
  const ok = await tools.execute('run_command', JSON.stringify({ command: 'echo hello' }), {});
  assert.match(ok.output, /^Exit code: 0\nhello/);
});

test('applyEdit: unique match, CRLF files, ambiguity errors', () => {
  assert.equal(applyEdit('a\r\nb\r\nc', 'a\nb', 'x\ny', false), 'x\r\ny\r\nc');
  assert.throws(() => applyEdit('x x', 'x', 'y', false), /matches 2 places/);
  assert.equal(applyEdit('x x', 'x', 'y', true), 'y y');
  assert.throws(() => applyEdit('abc', 'zzz', 'y', false), /not found/);
  assert.equal(applyEdit('cost', 'cost', '$& $1', false), '$& $1', 'replacement is literal');
});

test('globToRegExp', () => {
  assert.ok(globToRegExp('src/**/*.ts').test('src/a/b/c.ts'));
  assert.ok(globToRegExp('src/**/*.ts').test('src/c.ts'));
  assert.ok(globToRegExp('*.{js,ts}').test('x.ts'));
  assert.ok(!globToRegExp('*.py').test('x.pyc'));
});

test('trimHistory drops whole old turns first', () => {
  const big = 'x'.repeat(4000);
  const msgs = [
    { role: 'user' as const, content: big },
    { role: 'assistant' as const, content: '', toolCalls: [{ id: '1', name: 't', arguments: '{}' }] },
    { role: 'tool' as const, content: big, toolCallId: '1' },
    { role: 'user' as const, content: 'latest' },
  ];
  const t = trimHistory(msgs, 500);
  assert.deepEqual(t.map((m) => m.content), ['latest']);
});

test('a reply cut off by the context limit is flagged with a fix', async () => {
  const provider = new ScriptedProvider([() => ({ content: 'I can see several iss', toolCalls: [], finishReason: 'length' })]);
  const notices: string[] = [];
  const stats = await new Agent().run(
    'x',
    { provider, config: { ...cfg, kind: 'ollama', contextWindow: 4096 }, tools: createWorkspaceTools(host('/tmp', true), 'ask'), systemPrompt: 's', maxSteps: 3 },
    { onNotice: (n) => notices.push(n) },
  );
  assert.equal(stats.truncated, true);
  assert.match(notices[0], /cut off.*Increase "contextWindow".*currently 4096/);
});

test('security: symlinks/junctions cannot escape the workspace; odd-but-valid names work', async () => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-outside-'));
  await fs.writeFile(path.join(outside, 'secret.txt'), 'TOP SECRET');
  const root = await tempWorkspace({ '..notes.md': 'fine', 'src/a.ts': 'x' });
  let linked = true;
  try {
    await fs.symlink(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    linked = false; // symlinks not permitted on this machine
  }
  const tools = createWorkspaceTools(host(root, true), 'code');
  if (linked) {
    const r = await tools.execute('read_file', JSON.stringify({ path: 'link/secret.txt' }), {});
    assert.equal(r.ok, false);
    assert.match(r.output, /outside the workspace/);
    const w = await tools.execute('write_file', JSON.stringify({ path: 'link/new.txt', content: 'x' }), {});
    assert.match(w.output, /outside the workspace/);
    await assert.rejects(fs.access(path.join(outside, 'new.txt')));
  }
  assert.equal((await tools.execute('read_file', JSON.stringify({ path: '..notes.md' }), {})).ok, true, 'a file named "..notes.md" is inside');
  assert.match((await tools.execute('read_file', JSON.stringify({ path: 'src/../../x' }), {})).output, /outside the workspace/);
  assert.match((await tools.execute('read_file', JSON.stringify({ path: 'a\u0000b' }), {})).output, /Invalid path/);
});

test('agent executes a tool call that the model wrote as bare JSON text', async () => {
  const root = await tempWorkspace({ 'notes.md': 'secret word: PELICAN' });
  const provider = new ScriptedProvider([
    () => ({ content: '{"name": "read_file", "arguments": {"path": "notes.md"}}', toolCalls: [] }),
    (req) => {
      assert.match(req.messages.at(-1)!.content, /PELICAN/);
      return { content: 'The secret word is PELICAN.', toolCalls: [] };
    },
  ]);
  const stats = await new Agent().run('read notes.md', { provider, config: cfg, tools: createWorkspaceTools(host(root, true), 'ask'), systemPrompt: 's', maxSteps: 5 });
  assert.equal(stats.toolCalls, 1);
  assert.equal(stats.toolErrors, 0);
});

test('tool output is capped relative to the context window; missing paths give a plain message', async () => {
  const { maxToolOutput } = await import('../src/core/agent.js');
  assert.equal(maxToolOutput({ ...cfg, contextWindow: 8192 }), 6144);
  assert.equal(maxToolOutput({ ...cfg, contextWindow: 16384 }), 12288);
  assert.equal(maxToolOutput({ ...cfg, local: false, contextWindow: 200000 }), 30000);
  const root = await tempWorkspace({ 'big.txt': 'x'.repeat(50_000) });
  const tools = createWorkspaceTools(host(root, true), 'code');
  const r = await tools.execute('read_file', JSON.stringify({ path: 'big.txt' }), { maxOutputChars: 5000 });
  assert.ok(r.output.length < 5200 && /characters omitted/.test(r.output));
  const missing = await tools.execute('list_files', JSON.stringify({ path: 'media/images' }), {});
  assert.match(missing.output, /^Error: not found: .*media.images — it does not exist \(yet\)/);
});

test('workspaces with spaces and non-English characters work for file, shell and data tools', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omni ws é 日本 '));
  await fs.mkdir(path.join(root, 'données clients'), { recursive: true });
  await fs.writeFile(path.join(root, 'données clients', 'ventes été.csv'), 'région,montant\nNord,10\nSud,20\nNord,5\n');
  const h = host(root, true);
  const tools = createWorkspaceTools(h, 'code');
  const { createDataTools } = await import('../src/core/data/dataTools.js');
  createDataTools(h).forEach((t) => tools.add(t));
  assert.match((await tools.execute('list_files', JSON.stringify({ recursive: true }), {})).output, /données clients\/ventes été\.csv/);
  assert.match((await tools.execute('search_files', JSON.stringify({ pattern: 'Sud' }), {})).output, /ventes été\.csv:3: Sud,20/);
  assert.equal((await tools.execute('write_file', JSON.stringify({ path: 'résumé/notes ü.md', content: 'ok ✓' }), {})).ok, true);
  assert.equal(await fs.readFile(path.join(root, 'résumé', 'notes ü.md'), 'utf8'), 'ok ✓');
  const cmd = await tools.execute('run_command', JSON.stringify({ command: 'node -e "console.log(require(\'fs\').readdirSync(\'.\').join(\'|\'))"' }), {});
  assert.match(cmd.output, /Exit code: 0[\s\S]*données clients/);
  const tr = await tools.execute('transform_data', JSON.stringify({ input: 'données clients/ventes été.csv', output: 'données clients/total été.csv', steps: [{ op: 'group_by', by: ['région'], aggs: [{ column: 'montant', fn: 'sum', as: 'total' }] }] }), {});
  assert.equal(tr.ok, true, tr.output);
  assert.match(await fs.readFile(path.join(root, 'données clients', 'total été.csv'), 'utf8'), /Nord,15/);
});

test('invalid file-name characters give a clear error (not a misleading "not found")', { skip: process.platform !== 'win32' && 'Windows-only rule' }, async () => {
  const root = await tempWorkspace({ 'a.txt': 'x' });
  const tools = createWorkspaceTools(host(root, true), 'code');
  const r = await tools.execute('write_file', JSON.stringify({ path: 'media/audio>Welcome.wav', content: 'x' }), {});
  assert.match(r.output, /Invalid character ">" in path/);
  assert.equal((await tools.execute('read_file', JSON.stringify({ path: 'a.txt' }), {})).ok, true, 'normal paths still work');
});

test('agent: an empty reply mid-task gets a "continue" nudge instead of silently ending (real qwen3.5:4b quirk)', async () => {
  const { EMPTY_REPLY_NUDGE } = await import('../src/core/agent.js');
  const root = await tempWorkspace({ 'a.txt': 'hello' });
  const provider = new ScriptedProvider([
    () => ({ content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }] }),
    () => ({ content: '', toolCalls: [] }),
    (req) => {
      assert.equal(req.messages.at(-1)!.content, EMPTY_REPLY_NUDGE);
      return { content: 'It says hello.', toolCalls: [] };
    },
  ]);
  const agent = new Agent();
  const stats = await agent.run('what is in a.txt?', { provider, config: cfg, tools: createWorkspaceTools(host(root, true), 'code'), systemPrompt: 'sys', maxSteps: 10 });
  assert.equal(stats.emptyReplies, 1);
  assert.equal(stats.stoppedReason, 'done');
  assert.equal(agent.messages.at(-1)!.content, 'It says hello.');
  assert.ok(!agent.messages.some((m) => m.role === 'assistant' && !m.content && !m.toolCalls), 'no empty assistant turns kept');

  // A model that only ever replies empty stops after 2 nudges (no endless loop).
  const silent = new ScriptedProvider([() => ({ content: '', toolCalls: [] })]);
  const s2 = await new Agent().run('hi', { provider: silent, config: cfg, tools: createWorkspaceTools(host(root, true), 'code'), systemPrompt: 'sys', maxSteps: 10 });
  assert.equal(silent.requests.length, 3);
  assert.equal(s2.emptyReplies, 2);
});
