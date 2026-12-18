// @ts-check
/* Omni Agent chat UI (runs inside the VS Code webview). */
(function () {
  // @ts-ignore
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));

  const MODES = [
    { id: 'code', label: 'Code (agent)' },
    { id: 'ask', label: 'Ask (read-only)' },
    { id: 'data', label: 'Data analysis' },
    { id: 'viz', label: 'Visualisation' },
    { id: 'voice', label: 'Voice & speech' },
    { id: '3d', label: '2D → 3D' },
    { id: 'ads', label: 'Ad content' },
  ];

  const EXAMPLES = {
    code: ['Add input validation to the signup form', 'Write unit tests for utils.py and run them', 'Explain how the auth flow works'],
    ask: ['How does the auth flow work?', 'Where is the database connection configured?'],
    data: ['Profile data/sales.csv and clean it into data/clean/sales.csv', 'Which region had the highest revenue growth last quarter?', 'Merge customers.csv with orders.csv and find the top 10 customers'],
    viz: ['Chart monthly revenue by region from data/sales.csv', 'Show the distribution of order values as a histogram', 'Draw an architecture diagram of this project'],
    voice: ['Clone my voice from recordings/me.wav (it is my own voice)', 'Read docs/intro.md aloud as a voiceover', 'Check the quality of audio/podcast.wav'],
    '3d': ['Turn images/chair.png into a 3D model', 'Generate a product photo of a ceramic mug, then make it 3D', 'Make an embossed 3D relief of logo.png'],
    ads: ['Write Google Search ads for our yoga app and check them', 'Create a 5-slide Instagram carousel for our summer sale', 'Make a 10-second vertical video ad with a voiceover'],
  };
  const PLACEHOLDER = {
    code: 'Ask, or describe a coding task…',
    ask: 'Ask a question about the code…',
    data: 'Describe the data cleanup or analysis…',
    viz: 'Describe the chart, graph or diagram…',
    voice: 'Describe the speech or voice you need…',
    '3d': 'Which image should become 3D?',
    ads: 'Describe the product, audience and platform…',
  };

  let state = { providers: [], activeId: undefined, mode: 'code', busy: false, privacyMode: false, mcp: [], hasWorkspace: true };
  /** @type {HTMLElement | null} */ let turn = null; // current assistant turn
  /** @type {{el: HTMLElement, text: string} | null} */ let textSeg = null;
  /** @type {{el: HTMLElement, text: string} | null} */ let thinkSeg = null;
  const toolCards = new Map();

  // ---------------------------------------------------------------- layout
  app.innerHTML = `
    <div class="toolbar">
      <select id="provider" title="Model" aria-label="Model"></select>
      <select id="mode" title="Task" aria-label="Task mode"></select>
    </div>
    <div class="subbar">
      <span id="badge" class="badge"></span>
      <span id="mcp" class="mcp" title="MCP servers" role="button" tabindex="0" aria-label="MCP servers (activate to reload)"></span>
      <span class="spacer"></span>
      <button class="link" id="test" title="Test the selected model">Test model</button>
    </div>
    <div id="messages" class="messages" role="log" aria-live="polite" aria-label="Conversation"></div>
    <div class="composer">
      <textarea id="input" rows="3" aria-label="Message to the agent" placeholder="Ask, or describe a coding task…  (Enter to send, Shift+Enter for a new line)"></textarea>
      <div class="composer-actions">
        <span class="hint" id="hint" role="status"></span>
        <button id="send" class="primary">Send</button>
      </div>
    </div>`;

  const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
  const providerSel = $('provider');
  const modeSel = $('mode');
  const messages = $('messages');
  const input = $('input');
  const sendBtn = $('send');

  for (const m of MODES) {
    const o = document.createElement('option');
    o.value = m.id;
    o.textContent = m.label;
    o.disabled = !!m.disabled;
    modeSel.appendChild(o);
  }

  providerSel.addEventListener('change', () => {
    if (providerSel.value === '__add') {
      providerSel.value = state.activeId || '';
      vscode.postMessage({ type: 'command', command: 'omniAgent.addProvider' });
    } else vscode.postMessage({ type: 'selectProvider', id: providerSel.value });
  });
  modeSel.addEventListener('change', () => vscode.postMessage({ type: 'selectMode', mode: modeSel.value }));
  $('test').addEventListener('click', () => vscode.postMessage({ type: 'command', command: 'omniAgent.testProvider' }));
  $('mcp').addEventListener('click', () => vscode.postMessage({ type: 'command', command: 'omniAgent.reloadMcp' }));
  $('mcp').addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); vscode.postMessage({ type: 'command', command: 'omniAgent.reloadMcp' }); }
  });
  // Escape stops a running reply from anywhere in the panel.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.busy) vscode.postMessage({ type: 'stop' });
  });

  sendBtn.addEventListener('click', () => (state.busy ? vscode.postMessage({ type: 'stop' }) : send()));
  input.addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!state.busy) send();
    }
  });

  function send() {
    const text = input.value.trim();
    if (!text) return;
    if (!state.providers.length) {
      vscode.postMessage({ type: 'command', command: 'omniAgent.addProvider' });
      return;
    }
    addUser(text);
    input.value = '';
    vscode.postMessage({ type: 'send', text });
  }

  // ---------------------------------------------------------------- render
  function renderState() {
    providerSel.innerHTML = '';
    for (const p of state.providers) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = `${p.local ? '🖥' : '☁'} ${p.label}`;
      o.title = p.model;
      providerSel.appendChild(o);
    }
    const add = document.createElement('option');
    add.value = '__add';
    add.textContent = '+ Add model (local or API)…';
    providerSel.appendChild(add);
    providerSel.value = state.activeId || (state.providers.length ? '' : '__add');
    providerSel.disabled = state.busy;
    if (modeSel.value !== state.mode && !messages.querySelector('.msg')) messages.innerHTML = '';
    modeSel.value = state.mode;
    modeSel.disabled = state.busy;
    input.placeholder = `${PLACEHOLDER[state.mode] || PLACEHOLDER.code}  (Enter to send, Shift+Enter for a new line)`;

    const active = state.providers.find((p) => p.id === state.activeId);
    const badge = $('badge');
    badge.textContent = active ? (active.local ? 'Offline · local' : 'Online · API') : 'No model';
    badge.className = 'badge ' + (active ? (active.local ? 'local' : 'remote') : '');
    if (state.privacyMode) badge.textContent += ' · privacy mode';

    const ok = state.mcp.filter((s) => s.ok);
    const failed = state.mcp.filter((s) => !s.ok);
    const tools = ok.reduce((n, s) => n + s.tools.length, 0);
    const mcpEl = $('mcp');
    mcpEl.textContent = state.mcp.length ? `MCP ${ok.length}/${state.mcp.length} · ${tools} tools` : 'MCP: none';
    mcpEl.className = 'mcp' + (failed.length ? ' warn' : '');
    mcpEl.title = state.mcp.map((s) => `${s.ok ? '✓' : '✗'} ${s.name} (${s.kind})${s.ok ? `: ${s.tools.join(', ')}` : `: ${s.error}`}`).join('\n') ||
      'No MCP servers configured (setting omniAgent.mcpServers). Click to reload.';

    sendBtn.textContent = state.busy ? 'Stop' : 'Send';
    sendBtn.setAttribute('aria-label', state.busy ? 'Stop the agent (Escape)' : 'Send message (Enter)');
    sendBtn.className = state.busy ? 'danger' : 'primary';
    $('hint').textContent = !state.hasWorkspace ? 'Open a folder so the agent can work on files.' : state.trusted === false ? 'Restricted Mode: read-only until you trust this folder.' : '';

    if (!messages.children.length) renderEmpty();
  }

  function renderEmpty() {
    messages.innerHTML = '';
    const div = document.createElement('div');
    div.className = 'empty';
    if (!state.providers.length) {
      div.innerHTML = `<h3>Connect a model</h3>
        <p>Use any <b>local offline</b> model (Ollama, LM Studio, llama.cpp, vLLM…) or any <b>remote API</b> (OpenAI, Claude, Gemini, OpenRouter, Groq, Mistral, DeepSeek, or a custom URL).</p>`;
      const b = document.createElement('button');
      b.className = 'primary';
      b.textContent = 'Add model';
      b.onclick = () => vscode.postMessage({ type: 'command', command: 'omniAgent.addProvider' });
      div.appendChild(b);
    } else {
      div.innerHTML = `<h3>What should we build?</h3>
        <p>${state.mode === 'voice' ? 'The agent generates speech and clones voices (with recorded consent) using your speech engines, and checks every result.' : state.mode === '3d' ? 'The agent turns images into 3D models (.glb), checks the mesh and shows it in a 3D viewer.' : state.mode === 'ads' ? 'The agent writes and checks ad copy, generates images, and builds carousels and short videos with crisp on-brand text.' : state.mode === 'data' ? 'The agent profiles, cleans, reshapes and analyses CSV/JSON data (and Excel via Python), and saves results to new files.' : state.mode === 'viz' ? 'The agent creates interactive charts, graphs, diagrams and tables in the Views panel, and can export them as PNG/SVG.' : 'The agent can read, search and edit files in your workspace, run commands and call MCP tools.'} You approve every change.</p>
        <ul>${(EXAMPLES[state.mode] || EXAMPLES.code).map((e) => `<li>“${e}”</li>`).join('')}</ul>`;
    }
    messages.appendChild(div);
  }

  function clearEmpty() {
    const e = messages.querySelector('.empty');
    if (e) e.remove();
  }

  function addUser(text) {
    clearEmpty();
    const div = document.createElement('div');
    div.className = 'msg user';
    div.textContent = text;
    messages.appendChild(div);
    scroll();
  }

  function startTurn(model, local) {
    clearEmpty();
    turn = document.createElement('div');
    turn.className = 'msg assistant';
    const head = document.createElement('div');
    head.className = 'turn-head';
    head.textContent = `${local ? '🖥' : '☁'} ${model}`;
    turn.appendChild(head);
    const spin = document.createElement('div');
    spin.className = 'spinner';
    spin.textContent = 'Thinking…';
    turn.appendChild(spin);
    messages.appendChild(turn);
    textSeg = null;
    thinkSeg = null;
    scroll();
  }

  function ensureTurn() {
    if (!turn) startTurn('Assistant', false);
    return /** @type {HTMLElement} */ (turn);
  }

  function dropSpinner() {
    const s = turn && turn.querySelector('.spinner');
    if (s) s.remove();
  }

  function appendText(t) {
    const tr = ensureTurn();
    dropSpinner();
    if (!textSeg) {
      const el = document.createElement('div');
      el.className = 'md';
      tr.appendChild(el);
      textSeg = { el, text: '' };
    }
    textSeg.text += t;
    scheduleRender(textSeg);
  }

  function appendReasoning(t) {
    const tr = ensureTurn();
    dropSpinner();
    if (!thinkSeg) {
      const d = document.createElement('details');
      d.className = 'thinking';
      d.innerHTML = '<summary>Reasoning</summary><div class="think-body"></div>';
      tr.appendChild(d);
      thinkSeg = { el: /** @type {HTMLElement} */ (d.querySelector('.think-body')), text: '' };
    }
    thinkSeg.text += t;
    thinkSeg.el.textContent = thinkSeg.text;
    scroll();
  }

  let pending = new Set();
  let raf = 0;
  function scheduleRender(seg) {
    pending.add(seg);
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      for (const s of pending) s.el.innerHTML = markdown(s.text);
      pending.clear();
      wireCodeButtons();
      scroll();
    });
  }

  function toolLabel(name, argsJson) {
    let a = {};
    try { a = JSON.parse(argsJson || '{}'); } catch { /* ignore */ }
    const target = a.path || a.command || a.pattern || a.input || a.title || (a.code ? String(a.code).split(/\r?\n/)[0] : '') || '';
    const pretty = name.startsWith('mcp__') ? name.replace(/^mcp__/, 'MCP ').replace('__', ' › ') : name;
    return { pretty, target: String(target).slice(0, 120) };
  }

  function addToolCall(id, name, args) {
    const tr = ensureTurn();
    dropSpinner();
    textSeg = null;
    thinkSeg = null;
    const { pretty, target } = toolLabel(name, args);
    const d = document.createElement('details');
    d.className = 'tool running';
    d.innerHTML = `<summary><span class="status">⏳</span> <b></b> <code></code></summary><div class="tool-body"><div class="label">Arguments</div><pre class="args"></pre><div class="label">Result</div><pre class="result">…</pre></div>`;
    /** @type {HTMLElement} */ (d.querySelector('b')).textContent = pretty;
    /** @type {HTMLElement} */ (d.querySelector('code')).textContent = target;
    let argText = args;
    try { argText = JSON.stringify(JSON.parse(args), null, 2); } catch { /* raw */ }
    /** @type {HTMLElement} */ (d.querySelector('.args')).textContent = argText.length > 3000 ? argText.slice(0, 3000) + '\n…' : argText;
    tr.appendChild(d);
    toolCards.set(id, d);
    scroll();
  }

  function toolResult(id, ok, output) {
    const d = toolCards.get(id);
    if (!d) return;
    d.classList.remove('running');
    d.classList.add(ok ? 'ok' : 'fail');
    d.querySelector('.status').textContent = ok ? '✓' : '✗';
    d.querySelector('.result').textContent = output;
  }

  function addApproval(id, kind, title, detail) {
    const tr = ensureTurn();
    const card = document.createElement('div');
    card.className = 'approval';
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-label', `Approval needed: ${title}`);
    card.dataset.id = id;
    const what = kind === 'write' ? 'Review the diff that opened in the editor.' : kind === 'command' ? 'Command to run:' : kind === 'media' ? 'Media generation:' : 'Tool call:';
    card.innerHTML = `<div class="ap-title">⚠ <span></span></div><div class="ap-what"></div><pre></pre><div class="ap-actions"><button class="primary">Approve</button><button class="secondary">Reject</button></div>`;
    /** @type {HTMLElement} */ (card.querySelector('.ap-title span')).textContent = title;
    /** @type {HTMLElement} */ (card.querySelector('.ap-what')).textContent = what;
    /** @type {HTMLElement} */ (card.querySelector('pre')).textContent = detail;
    const [yes, no] = card.querySelectorAll('button');
    yes.onclick = () => vscode.postMessage({ type: 'approve', id, approved: true });
    no.onclick = () => vscode.postMessage({ type: 'approve', id, approved: false });
    tr.appendChild(card);
    scroll();
  }

  function approvalResolved(id, approved) {
    const card = messages.querySelector(`.approval[data-id="${id}"]`);
    if (!card) return;
    card.classList.add(approved ? 'approved' : 'rejected');
    const actions = card.querySelector('.ap-actions');
    if (actions) actions.textContent = approved ? '✓ Approved' : '✗ Rejected';
  }

  function addNotice(text, cls) {
    const tr = turn || messages;
    const div = document.createElement('div');
    div.className = 'notice ' + (cls || '');
    div.textContent = text;
    tr.appendChild(div);
    scroll();
  }

  function finishTurn(stats) {
    dropSpinner();
    if (turn && stats) {
      const f = document.createElement('div');
      f.className = 'stats';
      const tok = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));
      const parts = [
        `${stats.steps} step${stats.steps === 1 ? '' : 's'}`,
        `${stats.toolCalls} tool call${stats.toolCalls === 1 ? '' : 's'}${stats.toolErrors ? ` (${stats.toolErrors} failed)` : ''}`,
        `${stats.usageEstimated ? '~' : ''}${tok(stats.inputTokens)} in / ${tok(stats.outputTokens)} out tokens`,
        stats.tokensPerSec ? `${stats.tokensPerSec} tok/s` : '',
        stats.firstTokenMs !== undefined ? `first token ${(stats.firstTokenMs / 1000).toFixed(1)}s` : '',
        `${(stats.totalMs / 1000).toFixed(1)}s total`,
        stats.toolMode !== 'none' ? `tools: ${stats.toolMode}` : '',
        stats.stoppedReason !== 'done' ? stats.stoppedReason.replace('_', ' ') : '',
      ].filter(Boolean);
      f.textContent = parts.join(' · ');
      turn.appendChild(f);
    }
    turn = null;
    textSeg = null;
    thinkSeg = null;
    scroll();
  }

  function scroll() {
    messages.scrollTop = messages.scrollHeight;
  }

  // ------------------------------------------------------------- markdown
  function esc(s) {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function inline(s) {
    return esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');
  }

  function markdown(src) {
    const out = [];
    const parts = src.split(/^```/m);
    parts.forEach((part, i) => {
      if (i % 2 === 1) {
        const nl = part.indexOf('\n');
        const lang = nl >= 0 ? part.slice(0, nl).trim() : '';
        const code = (nl >= 0 ? part.slice(nl + 1) : '').replace(/\n$/, '');
        out.push(`<div class="code"><div class="code-head"><span>${esc(lang)}</span><span><button class="cb" data-act="copy">Copy</button><button class="cb" data-act="insert">Insert</button></span></div><pre><code>${esc(code)}</code></pre></div>`);
        return;
      }
      const lines = part.split('\n');
      let list = '';
      for (const raw of lines) {
        const line = raw.replace(/\s+$/, '');
        const li = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
        const h = /^(#{1,4})\s+(.*)$/.exec(line);
        if (li) {
          const tag = /^\s*\d+\./.test(line) ? 'ol' : 'ul';
          if (list !== tag) {
            if (list) out.push(`</${list}>`);
            out.push(`<${tag}>`);
            list = tag;
          }
          out.push(`<li>${inline(li[1])}</li>`);
          continue;
        }
        if (list) {
          out.push(`</${list}>`);
          list = '';
        }
        if (h) out.push(`<h${h[1].length + 2}>${inline(h[2])}</h${h[1].length + 2}>`);
        else if (line === '') out.push('<div class="gap"></div>');
        else out.push(`<p>${inline(line)}</p>`);
      }
      if (list) out.push(`</${list}>`);
    });
    return out.join('');
  }

  function wireCodeButtons() {
    messages.querySelectorAll('button.cb:not([data-wired])').forEach((b) => {
      b.setAttribute('data-wired', '1');
      b.addEventListener('click', () => {
        const code = b.closest('.code')?.querySelector('code')?.textContent ?? '';
        vscode.postMessage({ type: b.getAttribute('data-act'), text: code });
        if (b.getAttribute('data-act') === 'copy') {
          b.textContent = 'Copied';
          setTimeout(() => (b.textContent = 'Copy'), 1200);
        }
      });
    });
  }

  // ------------------------------------------------------------- messages
  window.addEventListener('message', (event) => handle(event.data));

  function handle(m) {
    switch (m.type) {
      case 'user':
        addUser(m.text);
        break;
      case 'restore':
        // Replay the saved transcript after a reload.
        messages.innerHTML = '';
        toolCards.clear();
        turn = null;
        for (const e of m.events) if (e.type !== 'state' && e.type !== 'restore') handle(e);
        if (!messages.children.length) renderEmpty();
        break;
      case 'state':
        state = m;
        renderState();
        break;
      case 'clear':
        messages.innerHTML = '';
        toolCards.clear();
        turn = null;
        renderEmpty();
        break;
      case 'assistantStart':
        startTurn(m.model, m.local);
        break;
      case 'delta':
        appendText(m.text);
        break;
      case 'reasoning':
        appendReasoning(m.text);
        break;
      case 'toolCall':
        addToolCall(m.id, m.name, m.args);
        break;
      case 'toolResult':
        toolResult(m.id, m.ok, m.output);
        break;
      case 'approval':
        addApproval(m.id, m.kind, m.title, m.detail);
        break;
      case 'approvalResolved':
        approvalResolved(m.id, m.approved);
        break;
      case 'notice':
        addNotice(m.text, 'info');
        break;
      case 'error':
        dropSpinner();
        addNotice(m.message, 'error');
        finishTurn(null);
        break;
      case 'done':
        finishTurn(m.stats);
        break;
    }
  }

  renderEmpty();
  vscode.postMessage({ type: 'ready' });
})();
