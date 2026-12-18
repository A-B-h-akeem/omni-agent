// @ts-check
/* Omni Agent "Views" panel: Vega-Lite charts, Mermaid diagrams, data tables. */
(function () {
  // @ts-ignore
  const vscode = acquireVsCodeApi();
  // @ts-ignore
  const vegaEmbed = window.vegaEmbed;
  // @ts-ignore
  const mermaid = window.mermaid;

  const stage = /** @type {HTMLElement} */ (document.getElementById('stage'));
  const historySel = /** @type {HTMLSelectElement} */ (document.getElementById('history'));
  const actions = /** @type {HTMLElement} */ (document.getElementById('actions'));
  /** @type {{title: string, req: any}[]} */
  const history = [];
  let currentView = null; // vega View
  let mermaidCount = 0;

  const dark = () => document.body.classList.contains('vscode-dark') || document.body.classList.contains('vscode-high-contrast');
  if (mermaid) mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark() ? 'dark' : 'default' });

  historySel.addEventListener('change', () => {
    const h = history[Number(historySel.value)];
    if (h) show(h.req).catch(() => {});
  });

  function button(label, onClick) {
    const b = document.createElement('button');
    b.textContent = label;
    b.onclick = onClick;
    actions.appendChild(b);
  }

  function save(format, data, title) {
    vscode.postMessage({ type: 'saveImage', format, data, title });
  }

  async function svgToPng(svgText, scale = 2) {
    const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('could not rasterise SVG')); img.src = url; });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil((img.width || 800) * scale);
      canvas.height = Math.ceil((img.height || 600) * scale);
      const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
      ctx.fillStyle = dark() ? '#1e1e1e' : '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png');
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function isLight(color) {
    const c = document.createElement('canvas').getContext('2d');
    if (!c) return true;
    c.fillStyle = '#000';
    c.fillStyle = String(color);
    c.fillRect(0, 0, 1, 1);
    const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 140;
  }

  async function renderVega(req) {
    if (!vegaEmbed) throw new Error('Vega libraries failed to load');
    const holder = document.createElement('div');
    holder.className = 'chart';
    stage.appendChild(holder);
    // Pick text colours that suit the chart's actual background: a spec that sets a
    // light background in a dark editor theme would otherwise get white-on-white labels.
    const bg = req.spec?.config?.background ?? req.spec?.background;
    const useDark = bg === undefined || bg === 'transparent' ? dark() : !isLight(bg);
    const result = await vegaEmbed(holder, req.spec, {
      actions: false,
      renderer: 'svg',
      theme: useDark ? 'dark' : undefined,
      config: { background: 'transparent' },
      tooltip: true,
    });
    currentView = result.view;
    // Surface runtime errors (bad expressions, etc.)
    await result.view.runAsync();
    button('Save PNG', async () => save('png', await result.view.toImageURL('png', 2), req.title));
    button('Save SVG', async () => save('svg', await result.view.toSVG(), req.title));
    button('Save spec', () => save('json', JSON.stringify(req.spec, null, 2), req.title));
    if (req.exportFormat === 'svg') return result.view.toSVG();
    if (req.exportFormat === 'png') return result.view.toImageURL('png', 2);
    return undefined;
  }

  async function renderMermaid(req) {
    if (!mermaid) throw new Error('Mermaid failed to load');
    await mermaid.parse(req.code); // throws with a readable syntax error
    const { svg } = await mermaid.render(`omni-mermaid-${++mermaidCount}`, req.code);
    const holder = document.createElement('div');
    holder.className = 'diagram';
    holder.innerHTML = svg;
    stage.appendChild(holder);
    button('Save SVG', () => save('svg', svg, req.title));
    button('Save PNG', async () => save('png', await svgToPng(svg), req.title));
    if (req.exportFormat === 'svg') return svg;
    if (req.exportFormat === 'png') return svgToPng(svg);
    return undefined;
  }

  function renderTable(req) {
    const { columns, rows } = req.table;
    let view = rows.slice();
    let sortCol = null;
    let desc = false;

    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    const tools = document.createElement('div');
    tools.className = 'table-tools';
    const filter = document.createElement('input');
    filter.placeholder = 'Filter rows…';
    const count = document.createElement('span');
    tools.append(filter, count);
    const scroller = document.createElement('div');
    scroller.className = 'table-scroll';
    const table = document.createElement('table');
    scroller.appendChild(table);
    wrap.append(tools, scroller);
    stage.appendChild(wrap);

    const fmt = (v) => (v === null || v === undefined ? '' : String(v));
    function draw() {
      const q = filter.value.trim().toLowerCase();
      view = q ? rows.filter((r) => columns.some((c) => fmt(r[c]).toLowerCase().includes(q))) : rows.slice();
      if (sortCol !== null) {
        view.sort((a, b) => {
          const x = a[sortCol], y = b[sortCol];
          if (x === y) return 0;
          if (x === null || x === undefined) return 1;
          if (y === null || y === undefined) return -1;
          const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
          return desc ? -c : c;
        });
      }
      const shown = view.slice(0, 2000);
      table.innerHTML = '';
      const thead = table.createTHead().insertRow();
      for (const c of columns) {
        const th = document.createElement('th');
        th.textContent = c + (sortCol === c ? (desc ? ' ▼' : ' ▲') : '');
        th.onclick = () => { if (sortCol === c) desc = !desc; else { sortCol = c; desc = false; } draw(); };
        thead.appendChild(th);
      }
      const body = table.createTBody();
      for (const r of shown) {
        const tr = body.insertRow();
        for (const c of columns) {
          const td = tr.insertCell();
          const v = r[c];
          td.textContent = fmt(v);
          if (v === null || v === undefined) td.className = 'null';
          else if (typeof v === 'number') td.className = 'num';
        }
      }
      count.textContent = `${view.length} of ${req.totalRows} rows${req.totalRows > rows.length ? ` (first ${rows.length} loaded)` : ''}${view.length > shown.length ? ', showing 2000' : ''}`;
    }
    filter.addEventListener('input', draw);
    draw();
    button('Save CSV', () => {
      const esc = (v) => { const s = fmt(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      save('csv', [columns.map(esc).join(','), ...view.map((r) => columns.map((c) => esc(r[c])).join(','))].join('\n'), req.title);
    });
    return undefined;
  }

  // ------------------------------------------------------------- media

  function loadImage(src) {
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = () => rej(new Error('could not load image'));
      img.src = src;
    });
  }

  async function svgImage(svg) {
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    try { return await loadImage(url); } finally { setTimeout(() => URL.revokeObjectURL(url), 5000); }
  }

  async function svgToPngExact(svg, w, h) {
    const img = await svgImage(svg);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = /** @type {CanvasRenderingContext2D} */ (c.getContext('2d'));
    ctx.drawImage(img, 0, 0, w, h);
    return c.toDataURL('image/png');
  }

  function caption(text) {
    if (!text) return;
    const p = document.createElement('pre');
    p.className = 'caption';
    p.textContent = text;
    stage.appendChild(p);
  }

  async function dataUriToBlobUrl(uri) {
    const blob = await (await fetch(uri)).blob();
    return URL.createObjectURL(blob);
  }

  async function renderImage(req) {
    const img = await loadImage(req.dataUri);
    img.className = 'media-image';
    stage.appendChild(img);
    caption(`${img.naturalWidth}×${img.naturalHeight}${req.caption ? ' · ' + req.caption : ''}`);
    button('Save image', () => save('png', req.dataUri, req.title));
  }

  async function renderAudio(req) {
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.src = await dataUriToBlobUrl(req.dataUri);
    audio.className = 'media-audio';
    stage.appendChild(audio);
    await new Promise((res, rej) => { audio.onloadedmetadata = res; audio.onerror = () => rej(new Error('the audio could not be decoded')); });
    // Waveform
    try {
      const ac = new AudioContext();
      const buf = await ac.decodeAudioData(await (await fetch(req.dataUri)).arrayBuffer());
      const c = document.createElement('canvas');
      c.width = 900; c.height = 90; c.className = 'wave';
      const g = /** @type {CanvasRenderingContext2D} */ (c.getContext('2d'));
      const data = buf.getChannelData(0);
      const step = Math.max(1, Math.floor(data.length / c.width));
      g.fillStyle = getComputedStyle(document.body).getPropertyValue('--vscode-charts-blue') || '#3b82f6';
      for (let x = 0; x < c.width; x++) {
        let mn = 1, mx = -1;
        for (let i = x * step; i < (x + 1) * step && i < data.length; i++) { const v = data[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
        g.fillRect(x, (1 - mx) * 45, 1, Math.max(1, (mx - mn) * 45));
      }
      stage.insertBefore(c, audio);
      ac.close();
    } catch { /* waveform is optional */ }
    caption(req.caption);
    try { await audio.play(); } catch { /* autoplay may be blocked */ }
  }

  async function renderModel(req) {
    // @ts-ignore
    if (!customElements.get('model-viewer')) throw new Error('3D viewer failed to load');
    const mv = document.createElement('model-viewer');
    mv.setAttribute('camera-controls', '');
    mv.setAttribute('auto-rotate', '');
    mv.setAttribute('shadow-intensity', '1');
    mv.setAttribute('exposure', '1');
    mv.className = 'model';
    const url = await dataUriToBlobUrl(req.dataUri);
    const loaded = new Promise((res, rej) => {
      mv.addEventListener('load', res, { once: true });
      mv.addEventListener('error', (e) => rej(new Error(`model failed to load: ${e.detail?.type ?? 'unknown error'}`)), { once: true });
      setTimeout(() => rej(new Error('model did not load within 60s')), 60000);
    });
    mv.setAttribute('src', url);
    stage.appendChild(mv);
    await loaded;
    caption(req.caption);
    button('Save .glb', () => save('glb', req.dataUri, req.title));
  }

  async function renderCarousel(req) {
    const strip = document.createElement('div');
    strip.className = 'carousel';
    stage.appendChild(strip);
    const pngs = [];
    for (const s of req.slides) {
      const png = await svgToPngExact(s.svg, s.width, s.height);
      pngs.push(png);
      const img = document.createElement('img');
      img.src = png;
      img.title = `${s.width}×${s.height}`;
      strip.appendChild(img);
    }
    caption(`${req.slides.length} slides · ${req.slides[0].width}×${req.slides[0].height} · scroll sideways`);
    pngs.forEach((p, i) => button(`Slide ${i + 1}`, () => save('png', p, `${req.title}_slide_${i + 1}`)));
    return { images: pngs };
  }

  async function waitForMediabunny() {
    // @ts-ignore
    if (window.Mediabunny) return window.Mediabunny;
    await new Promise((res, rej) => {
      window.addEventListener('mediabunny-ready', res, { once: true });
      setTimeout(() => rej(new Error('video encoder library failed to load')), 10000);
    });
    // @ts-ignore
    return window.Mediabunny;
  }

  /**
   * Encode the video frame by frame with WebCodecs (VP9 + Opus) and mux it to WebM.
   * Deterministic and faster than real time; needs no playback, so webview
   * autoplay rules and window visibility do not matter.
   */
  async function renderVideo(req) {
    const MB = await waitForMediabunny();
    const { width: W, height: H } = req;
    const FPS = req.fps || 30;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    canvas.className = 'video-canvas';
    stage.appendChild(canvas);
    const status = document.createElement('div');
    status.className = 'caption';
    stage.appendChild(status);
    const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
    const imgs = [];
    for (const s of req.scenes) imgs.push(await svgImage(s.svg));
    const starts = [];
    let total = 0;
    for (const s of req.scenes) { starts.push(total); total += s.durationSec; }

    const FADE = 0.4;
    const draw = (t) => {
      let i = starts.findIndex((s, k) => t >= s && t < s + req.scenes[k].durationSec);
      if (i < 0) i = req.scenes.length - 1;
      const local = t - starts[i];
      const dur = req.scenes[i].durationSec;
      const paint = (k, alpha, p) => {
        const z = 1 + 0.06 * p; // gentle Ken Burns zoom
        ctx.globalAlpha = alpha;
        ctx.drawImage(imgs[k], (W - W * z) / 2, (H - H * z) / 2, W * z, H * z);
      };
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
      paint(i, Math.min(1, i === 0 ? local / FADE : 1), local / dur);
      if (i + 1 < req.scenes.length && dur - local < FADE) paint(i + 1, 1 - (dur - local) / FADE, 0);
      if (t > total - FADE) { ctx.globalAlpha = Math.min(1, (t - (total - FADE)) / FADE); ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); }
      ctx.globalAlpha = 1;
    };

    const videoCodec = (await MB.canEncodeVideo('vp9', { width: W, height: H })) ? 'vp9' : (await MB.canEncodeVideo('vp8', { width: W, height: H })) ? 'vp8' : undefined;
    if (!videoCodec) throw new Error('this VS Code build cannot encode VP9 or VP8 video (WebCodecs unavailable)');
    let audioBuffer;
    if (req.audioDataUri) {
      // Offline decode (no playback) — allowed without a user gesture. 48 kHz suits Opus.
      const off = new OfflineAudioContext(2, 1, 48000);
      audioBuffer = await off.decodeAudioData(await (await fetch(req.audioDataUri)).arrayBuffer());
      if (audioBuffer.duration > total) {
        // Trim the voiceover to the video length so the file ends cleanly.
        const n = Math.floor(total * audioBuffer.sampleRate);
        const trimmed = new AudioBuffer({ length: n, numberOfChannels: audioBuffer.numberOfChannels, sampleRate: audioBuffer.sampleRate });
        for (let c = 0; c < audioBuffer.numberOfChannels; c++) trimmed.copyToChannel(audioBuffer.getChannelData(c).subarray(0, n), c);
        audioBuffer = trimmed;
      }
    }

    const frames = Math.round(total * FPS);
    const encodeOnce = async (audioCodec) => {
      // WebM only allows Opus/Vorbis; raw PCM audio needs the Matroska (.mkv) container.
      const container = audioCodec && audioCodec.startsWith('pcm') ? 'mkv' : 'webm';
      const output = new MB.Output({ format: container === 'mkv' ? new MB.MkvOutputFormat() : new MB.WebMOutputFormat(), target: new MB.BufferTarget() });
      const videoSource = new MB.CanvasSource(canvas, { codec: videoCodec, bitrate: MB.QUALITY_HIGH });
      output.addVideoTrack(videoSource, { frameRate: FPS });
      let audioSource;
      if (audioBuffer && audioCodec) {
        audioSource = new MB.AudioBufferSource(audioCodec.startsWith('pcm') ? { codec: audioCodec } : { codec: audioCodec, bitrate: MB.QUALITY_MEDIUM });
        output.addAudioTrack(audioSource);
      }
      await output.start();
      if (audioSource) await audioSource.add(audioBuffer);
      for (let f = 0; f < frames; f++) {
        const t = f / FPS;
        draw(t);
        await videoSource.add(t, 1 / FPS, { keyFrame: f % (FPS * 2) === 0 });
        if (f % 15 === 0) status.textContent = `Encoding frame ${f + 1} / ${frames}…`;
      }
      await output.finalize();
      return { bytes: output.target.buffer, container };
    };

    let result;
    let audioMode = 'none';
    if (!audioBuffer) result = await encodeOnce(undefined);
    else {
      try {
        result = await encodeOnce('opus');
        audioMode = 'opus';
      } catch (err) {
        // VS Code's Electron disables audio encoders ("product policy"): fall back to uncompressed PCM.
        vscode.postMessage({ type: 'log', text: `Opus encoding unavailable (${err && err.message}); using PCM audio in MKV` });
        result = await encodeOnce('pcm-s16');
        audioMode = 'pcm';
      }
    }
    const { container } = result;
    const bytes = result.bytes;
    if (!bytes || !bytes.byteLength) throw new Error('the encoder produced no data');
    const blob = new Blob([bytes], { type: container === 'mkv' ? 'video/x-matroska' : 'video/webm' });
    const dataUrl = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(blob); });
    canvas.remove();
    const video = document.createElement('video');
    video.controls = true;
    video.src = URL.createObjectURL(blob);
    video.className = 'media-video';
    stage.insertBefore(video, status);
    status.textContent = `${W}×${H} · ${total.toFixed(1)} s · ${frames} frames · ${videoCodec.toUpperCase()}${audioMode === 'opus' ? ' + Opus' : audioMode === 'pcm' ? ' + PCM audio (.mkv)' : ''} · ${Math.round(blob.size / 1024)} KB`;
    button('Save video', () => save(container, dataUrl, req.title));
    return { images: [dataUrl], durationSec: Math.round(total * 10) / 10, audioMode, container };
  }

  async function decodeHeightmap(req) {
    const img = await loadImage(req.dataUri);
    const k = Math.min(1, req.maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(2, Math.round(img.naturalWidth * k));
    const h = Math.max(2, Math.round(img.naturalHeight * k));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = /** @type {CanvasRenderingContext2D} */ (c.getContext('2d'));
    g.drawImage(img, 0, 0, w, h);
    const px = g.getImageData(0, 0, w, h).data;
    const values = new Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const a = px[i * 4 + 3] / 255;
      values[i] = ((0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2]) / 255) * a;
    }
    const tk = Math.min(1, 1024 / Math.max(img.naturalWidth, img.naturalHeight));
    const tc = document.createElement('canvas');
    tc.width = Math.round(img.naturalWidth * tk); tc.height = Math.round(img.naturalHeight * tk);
    /** @type {CanvasRenderingContext2D} */ (tc.getContext('2d')).drawImage(img, 0, 0, tc.width, tc.height);
    stage.appendChild(img);
    img.className = 'media-image';
    caption(`Decoded ${img.naturalWidth}×${img.naturalHeight} → ${w}×${h} height map`);
    return { heightmap: { width: w, height: h, values, texturePng: tc.toDataURL('image/png') } };
  }

  async function show(req) {
    if (currentView) { try { currentView.finalize(); } catch { /* ignore */ } currentView = null; }
    stage.innerHTML = '';
    actions.innerHTML = '';
    const h = document.createElement('h2');
    h.textContent = req.title;
    stage.appendChild(h);
    if (req.kind === 'vega-lite') return renderVega(req);
    if (req.kind === 'mermaid') return renderMermaid(req);
    if (req.kind === 'table') return renderTable(req);
    if (req.kind === 'image') return renderImage(req);
    if (req.kind === 'audio') return renderAudio(req);
    if (req.kind === 'model3d') return renderModel(req);
    if (req.kind === 'carousel') return renderCarousel(req);
    if (req.kind === 'video') return renderVideo(req);
    if (req.kind === 'heightmap') return decodeHeightmap(req);
    throw new Error(`unknown view kind ${req.kind}`);
  }

  function addHistory(req) {
    history.push({ title: req.title, req });
    const o = document.createElement('option');
    o.value = String(history.length - 1);
    o.textContent = `${history.length}. ${req.title} (${req.kind === 'vega-lite' ? 'chart' : req.kind})`;
    historySel.appendChild(o);
    historySel.value = o.value;
  }

  window.addEventListener('message', async (event) => {
    const m = event.data;
    if (m.type !== 'render') return;
    try {
      const out = await show(m.req);
      if (m.req.kind !== 'heightmap') addHistory(m.req);
      const extra = out && typeof out === 'object' ? out : { image: out };
      vscode.postMessage({ type: 'rendered', id: m.id, ok: true, ...extra });
    } catch (err) {
      const msg = (err && (err.message || err.str)) || String(err);
      stage.innerHTML = '';
      const e = document.createElement('pre');
      e.className = 'error';
      e.textContent = `Could not render "${m.req.title}":\n${msg}`;
      stage.appendChild(e);
      vscode.postMessage({ type: 'rendered', id: m.id, ok: false, error: msg });
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
