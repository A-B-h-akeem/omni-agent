import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { Agent } from '../src/core/agent';
import { checkAdCopy, composeSlide, contrastRatio, resolveFormat, wrapText } from '../src/core/media/ads';
import { analyzeAudio, encodeWav } from '../src/core/media/audio';
import { engineHttp, EngineConfig, fill, getPath, MediaEngine, nearestAspect, snapSize } from '../src/core/media/engines';
import { createMediaTools, imageInfo, MediaHost, MediaRender } from '../src/core/media/mediaTools';
import { analyzeModel, buildReliefGlb } from '../src/core/media/model3d';
import { encodePng } from '../src/core/media/png';
import { ToolRegistry } from '../src/core/tools/registry';
import { createWorkspaceTools } from '../src/core/tools/workspaceTools';
import { ChatRequest, ChatResult, LLMProvider } from '../src/core/types';
import { startServer } from './helpers';

const tone = (sec: number, amp = 0.5, rate = 16000) => encodeWav(Float32Array.from({ length: Math.round(sec * rate) }, (_, i) => amp * Math.sin((2 * Math.PI * 220 * i) / rate)), rate);
const png = (w = 8, h = 6) => encodePng(w, h, (x, y) => [x * 30, y * 40, 120]);

// ------------------------------------------------------------------ audio

test('audio: WAV duration, loudness, clipping and silence checks', () => {
  const ok = analyzeAudio(tone(2));
  assert.equal(ok.format, 'wav');
  assert.equal(ok.durationSec, 2);
  assert.equal(ok.sampleRate, 16000);
  assert.equal(ok.peakDbfs, -6);
  assert.deepEqual(ok.issues, []);

  assert.match(analyzeAudio(tone(2, 0.001)).issues.join(), /almost silent/);
  assert.match(analyzeAudio(tone(2, 1.4)).issues.join(), /Clipping/);
  assert.match(analyzeAudio(tone(0.1)).issues.join(), /shorter than 0\.3/);
  const half = encodeWav(Float32Array.from({ length: 32000 }, (_, i) => (i < 8000 ? 0.5 * Math.sin(i / 3) : 0)), 16000);
  assert.match(analyzeAudio(half).issues.join(), /75% of the audio is silence/);
  assert.equal(analyzeAudio(Buffer.from('hello world, not audio')).format, 'unknown');
});

test('audio: MP3 frame scan gives duration and bitrate', () => {
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0x44]); // MPEG-1 Layer III, 128 kbps, 44.1 kHz, mono
  const mp3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'latin1'), ...Array(100).fill(frame)]);
  const r = analyzeAudio(mp3);
  assert.equal(r.format, 'mp3');
  assert.equal(r.bitrateKbps, 128);
  assert.equal(r.sampleRate, 44100);
  assert.equal(r.durationSec, 2.612);
});

// --------------------------------------------------------------------- 3D

test('3D: relief builder produces a valid, closed, textured GLB', () => {
  const values = Array.from({ length: 16 }, (_, i) => (i % 4) / 3);
  const glb = buildReliefGlb({ width: 4, height: 4, values }, png(4, 4), { depth: 0.2 });
  const r = analyzeModel(glb, 'x.glb');
  assert.equal(r.format, 'glb');
  assert.equal(r.meshes, 1);
  assert.equal(r.vertices, 32, 'front + back grid');
  assert.equal(r.triangles, 18 + 18 + 12 * 2, 'front + back + wall strips');
  // Closed and manifold: every edge is shared by exactly two triangles (3D-printable).
  const jsonLen = glb.readUInt32LE(12);
  const gltf = JSON.parse(glb.subarray(20, 20 + jsonLen).toString('utf8'));
  const bin = glb.subarray(20 + jsonLen + 8);
  const view = gltf.bufferViews[gltf.accessors[2].bufferView];
  const idx = new Uint32Array(bin.buffer.slice(bin.byteOffset + view.byteOffset, bin.byteOffset + view.byteOffset + view.byteLength));
  const edges = new Map<string, number>();
  for (let i = 0; i < idx.length; i += 3) {
    for (const [p, q] of [[idx[i], idx[i + 1]], [idx[i + 1], idx[i + 2]], [idx[i + 2], idx[i]]]) {
      const k = p < q ? `${p}-${q}` : `${q}-${p}`;
      edges.set(k, (edges.get(k) ?? 0) + 1);
    }
  }
  assert.ok([...edges.values()].every((n) => n === 2), 'watertight and manifold');
  assert.equal(r.textures, 1);
  assert.deepEqual(r.bounds!.size, [1, 1, 0.22]);
  assert.deepEqual(r.issues, []);
  assert.throws(() => buildReliefGlb({ width: 1, height: 1, values: [0] }, undefined), /at least 2×2/);
});

test('3D: OBJ stats, truncated GLB and non-models are reported', () => {
  const obj = analyzeModel(Buffer.from('o cube\nv 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 1\nusemtl red\nf 1 2 3 4\nf 1 3 4\n'), 'a.obj');
  assert.equal(obj.format, 'obj');
  assert.equal(obj.vertices, 4);
  assert.equal(obj.triangles, 3);
  assert.match(obj.issues.join(), /Only 3 triangles/);
  const glb = buildReliefGlb({ width: 3, height: 3, values: Array(9).fill(0.5) }, undefined);
  assert.match(analyzeModel(glb.subarray(0, glb.length - 40)).issues.join(), /truncated|smaller than the declared/);
  assert.equal(analyzeModel(Buffer.from([1, 2, 3])).format, 'unknown');
});

// -------------------------------------------------------------------- ads

test('ads: copy checker enforces limits and flags policy risks', () => {
  const r = checkAdCopy('google_search', {
    headline: ['Yoga at Home in 10 Minutes', 'The #1 Yoga App — Guaranteed Results!!', 'Stretch 🧘 daily'],
    description: 'Short guided sessions for busy people. Start your free 7-day trial today.',
  });
  const by = Object.fromEntries(r.results.map((x) => [x.field, x]));
  assert.equal(by['headline[1]'].ok, true);
  assert.equal(by['headline[2]'].ok, false, '38 chars > 30');
  assert.match(by['headline[2]'].notes.join(), /superlative.*guarantees|guarantees.*superlative|#1/);
  assert.match(by['headline[2]'].notes.join(), /repeated punctuation/);
  assert.equal(by['headline[3]'].ok, false, 'emoji not allowed on Google');
  assert.match(r.summary, /Google Search ad.*2 failing/);
  const meta = checkAdCopy('meta', { headline: 'Fresh coffee, delivered' });
  assert.match(meta.summary, /primary_text.*required field is missing/);
  assert.throws(() => checkAdCopy('myspace', {}), /Unknown platform/);
});

test('ads: contrast, wrapping, formats and slide composition checks', () => {
  assert.equal(contrastRatio('#ffffff', '#000000'), 21);
  assert.ok(contrastRatio('#ffffff', '#ffd43b') < 2);
  const w = wrapText('one two three four five six seven eight nine ten', 50, 300, 2);
  assert.equal(w.lines.length, 2);
  assert.equal(w.overflow, true);
  assert.deepEqual(resolveFormat('instagram', 'portrait'), { width: 1080, height: 1350 });
  assert.deepEqual(resolveFormat(undefined, '9:16'), { width: 1080, height: 1920 });
  assert.deepEqual(resolveFormat(undefined, '1200x628'), { width: 1200, height: 628 });
  assert.deepEqual(resolveFormat(undefined, 'story'), { width: 1080, height: 1920 }, 'named format without a platform');
  assert.match(checkAdCopy('x', { text: 'Rated #1 by users' }).summary, /risky claim "#1"/);
  assert.doesNotMatch(checkAdCopy('x', { text: 'Call 1-800-#123 today' }).summary, /risky/);
  // Real false positive from a qwen3.5:4b run: "Treat yourself" is not a health claim.
  assert.doesNotMatch(checkAdCopy('instagram', { caption: 'Treat yourself to better coffee' }).summary, /risky/);
  assert.match(checkAdCopy('instagram', { caption: 'Our tea treats anxiety naturally' }).summary, /health claims/);

  const good = composeSlide({ headline: 'Summer sale', body: 'Up to 40% off sandals.', cta: 'Shop now' }, 0, 3, { width: 1080, height: 1080 }, { name: 'Sunny' });
  assert.deepEqual(good.checks, []);
  assert.match(good.svg, /<text[^>]*>Summer sale<\/text>/);
  assert.match(good.svg, /Shop now/);
  assert.equal((good.svg.match(/<circle/g) ?? []).length, 3, 'page dots');
  const bad = composeSlide({ headline: 'A headline that is far far far far far far far far far far far far far far far too long', cta: 'Go' }, 1, 2, { width: 1080, height: 1080 }, { primary: '#fffbe6', secondary: '#fff3bf' });
  assert.match(bad.checks.join(), /contrast is 1\.\d+:1/);
  assert.match(bad.checks.join(), /Headline is too long/);
  assert.ok(!good.svg.includes('<script'), 'no scripts in SVG');
  const xss = composeSlide({ headline: '<script>alert(1)</script>' }, 0, 1, { width: 500, height: 500 });
  assert.ok(!xss.svg.includes('<script>'), 'text is escaped');
});

// --------------------------------------------------------- engine adapters

test('engine helpers: templates, paths, size snapping', () => {
  assert.deepEqual(fill({ a: '{{n}}', b: 'x-{{n}}-{{s}}', c: ['{{s}}'] }, { n: 5, s: 'hi' }), { a: 5, b: 'x-5-hi', c: ['hi'] });
  assert.equal(getPath({ data: [{ b64: 'x' }] }, 'data.0.b64'), 'x');
  assert.equal(snapSize(1080, 1920, ['1024x1024', '1536x1024', '1024x1536']), '1024x1536');
  assert.equal(nearestAspect(1200, 628), '16:9');
  assert.equal(nearestAspect(1080, 1350), '4:5');
});

test('engines: OpenAI images, Stable Diffusion WebUI and Stability over HTTP', async () => {
  const image = png();
  const seen: any[] = [];
  const srv = await startServer((req, res) => {
    seen.push(req);
    if (req.path === '/v1/images/generations') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: image.toString('base64'), revised_prompt: 'a cat, cinematic' }] }));
    } else if (req.path === '/sdapi/v1/txt2img') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ images: [image.toString('base64')] }));
    } else if (req.path.startsWith('/v2beta/stable-image/generate/core')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(image);
    } else if (req.path === '/v2beta/3d/stable-fast-3d') {
      res.writeHead(200, { 'content-type': 'model/gltf-binary' });
      res.end(buildReliefGlb({ width: 3, height: 3, values: Array(9).fill(0.3) }, undefined));
    } else {
      res.writeHead(404).end();
    }
  });
  try {
    const oa = new MediaEngine({ id: 'o', kind: 'openai-images', baseUrl: `${srv.url}/v1`, model: 'gpt-image-1' }, 'sk-1');
    const r1 = await oa.generateImage({ prompt: 'a cat', width: 1080, height: 1350 });
    assert.deepEqual(r1.data, image);
    assert.equal(r1.meta?.revised_prompt, 'a cat, cinematic');
    assert.equal(seen[0].body.size, '1024x1536');
    assert.equal(seen[0].headers.authorization, 'Bearer sk-1');

    const sd = new MediaEngine({ id: 's', kind: 'a1111', baseUrl: srv.url, local: true, options: { steps: 12 } });
    await sd.generateImage({ prompt: 'a dog', width: 1920, height: 1080 });
    assert.deepEqual([seen[1].body.width, seen[1].body.height, seen[1].body.steps], [1024, 576, 12]);

    const st = new MediaEngine({ id: 't', kind: 'stability', baseUrl: srv.url }, 'sk-st');
    assert.deepEqual((await st.generateImage({ prompt: 'x', width: 1080, height: 1920 })).data, image);
    assert.match(String(seen[2].body), /name="aspect_ratio"\r\n\r\n9:16/);
    const g = await st.imageTo3D({ image: { name: 'in.png', data: image } });
    assert.equal(analyzeModel(g.data).format, 'glb');
    assert.match(String(seen[3].body), /filename="in.png"/);

    await assert.rejects(new MediaEngine({ id: 'x', kind: 'a1111' }).speak({ text: 'hi' }), /cannot do tts/);
  } finally {
    await srv.close();
  }
});

test('engines: voice cloning + speech for ElevenLabs and XTTS, OpenAI-compatible TTS', async () => {
  const wav = tone(1.5);
  const seen: any[] = [];
  const srv = await startServer((req, res) => {
    seen.push(req);
    if (req.path === '/v1/voices/add') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"voice_id":"v123"}'); }
    else if (req.path.startsWith('/v1/text-to-speech/v123')) { res.writeHead(200, { 'content-type': 'audio/mpeg' }); res.end(wav); }
    else if (req.path === '/upload_sample') { res.writeHead(200).end('{}'); }
    else if (req.path === '/tts_to_audio/') { res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(wav); }
    else if (req.path === '/v1/audio/speech') { res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(wav); }
    else res.writeHead(404).end();
  });
  try {
    const el = new MediaEngine({ id: 'e', kind: 'elevenlabs', baseUrl: srv.url }, 'xi-key');
    const c = await el.cloneVoice({ name: 'Anna', samples: [{ name: 'a.wav', data: wav }] });
    assert.deepEqual(c, { voiceId: 'v123', zeroShot: false });
    assert.equal(seen[0].headers['xi-api-key'], 'xi-key');
    assert.match(String(seen[0].body), /name="files"; filename="a.wav"/);
    await el.speak({ text: 'Hello there', voiceId: 'v123' });
    assert.equal(seen[1].body.text, 'Hello there');

    const xt = new MediaEngine({ id: 'x', kind: 'xtts', baseUrl: srv.url, local: true });
    const xc = await xt.cloneVoice({ name: 'My Voice', samples: [{ name: 'me.wav', data: wav }] });
    assert.equal(xc.voiceId, 'My_Voice');
    const xs = await xt.speak({ text: 'Hola', voiceId: xc.voiceId, language: 'es' });
    assert.equal(analyzeAudio(xs.data).durationSec, 1.5);
    assert.deepEqual(seen[3].body, { text: 'Hola', speaker_wav: 'My_Voice', language: 'es' });

    const ko = new MediaEngine({ id: 'k', kind: 'openai-speech', baseUrl: `${srv.url}/v1`, model: 'kokoro', options: { voice: 'af_heart' } });
    await ko.speak({ text: 'Test' });
    assert.deepEqual([seen[4].body.model, seen[4].body.voice, seen[4].body.response_format], ['kokoro', 'af_heart', 'wav']);
  } finally {
    await srv.close();
  }
});

test('engines: Meshy async image→3D with polling and download', async () => {
  const glb = buildReliefGlb({ width: 3, height: 3, values: Array(9).fill(0.4) }, undefined);
  let polls = 0;
  const srv = await startServer((req, res) => {
    if (req.path === '/openapi/v1/image-to-3d' && req.method === 'POST') {
      assert.match(req.body.image_url, /^data:image\/png;base64,/);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"result":"task-1"}');
    } else if (req.path === '/openapi/v1/image-to-3d/task-1') {
      polls++;
      const done = polls >= 3;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: done ? 'SUCCEEDED' : 'IN_PROGRESS', progress: polls * 30, model_urls: done ? { glb: `${srvUrl}/files/model.glb` } : {} }));
    } else if (req.path === '/files/model.glb') {
      res.writeHead(200).end(glb);
    } else res.writeHead(404).end();
  });
  const srvUrl = srv.url;
  try {
    const progress: string[] = [];
    const m = new MediaEngine({ id: 'm', kind: 'meshy', baseUrl: srv.url, options: { poll_interval_sec: 0.02 } }, 'msy');
    const r = await m.imageTo3D({ image: { name: 'chair.png', data: png() } }, undefined, (p) => progress.push(p));
    assert.deepEqual(r.data, glb);
    assert.equal(polls, 3);
    assert.deepEqual(progress, ['IN_PROGRESS 30%', 'IN_PROGRESS 60%', 'SUCCEEDED 90%']);
  } finally {
    await srv.close();
  }
});

test('engines: universal HTTP template adapter (JSON + async polling)', async () => {
  const glb = buildReliefGlb({ width: 3, height: 3, values: Array(9).fill(0.2) }, undefined);
  const seen: any[] = [];
  let n = 0;
  const srv = await startServer((req, res) => {
    seen.push(req);
    if (req.path === '/jobs') res.writeHead(200, { 'content-type': 'application/json' }).end('{"job":{"id":"j9"}}');
    else if (req.path === '/jobs/j9') {
      n++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(n < 2 ? { state: 'running' } : { state: 'done', output: { glb: glb.toString('base64') } }));
    } else if (req.path === '/fail') res.writeHead(200, { 'content-type': 'application/json' }).end('{"job":{"id":"bad"}}');
    else if (req.path === '/jobs/bad') res.writeHead(200, { 'content-type': 'application/json' }).end('{"state":"error","message":"out of memory"}');
  });
  try {
    const cfg: EngineConfig = {
      id: 'hunyuan', kind: 'http', capabilities: ['image-to-3d'], local: true, options: { steps: 30 },
      request: { url: `${srv.url}/jobs`, headers: { 'x-key': '{{api_key}}' }, body: { image: '{{image_base64}}', steps: '{{steps}}', name: 'job-{{image_name}}' } },
      poll: { idField: 'job.id', request: { url: `${srv.url}/jobs/{{id}}` }, statusField: 'state', doneValues: ['done'], failValues: ['error'], errorField: 'message', result: { type: 'json', field: 'output.glb', ext: 'glb' }, intervalSec: 0.02 },
    };
    const r = await new MediaEngine(cfg, 'secret').imageTo3D({ image: { name: 'a.png', data: png() } });
    assert.deepEqual(r.data, glb);
    assert.equal(seen[0].headers['x-key'], 'secret');
    assert.equal(seen[0].body.steps, 30, 'whole-placeholder keeps the number type');
    assert.equal(seen[0].body.name, 'job-a.png');
    assert.equal(Buffer.from(seen[0].body.image, 'base64').readUInt32BE(0), 0x89504e47);
    await assert.rejects(new MediaEngine({ ...cfg, request: { url: `${srv.url}/fail`, body: {} } }).imageTo3D({ image: { name: 'a.png', data: png() } }), /failed \(error\): out of memory/);
  } finally {
    await srv.close();
  }
});

test('engines: universal command adapter runs a local program safely (no shell)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-cmd-'));
  const script = path.join(dir, 'fake_tts.js');
  // Writes a WAV whose length depends on the text, to prove args arrive intact.
  await fs.writeFile(script, `
    const fs = require('fs');
    const [,, textFile, out, lang] = process.argv;
    const text = fs.readFileSync(textFile, 'utf8');
    if (lang !== 'en') process.exit(3);
    const n = 16000 * Math.max(0.5, text.length / 20);
    const h = Buffer.alloc(44); const d = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) d.writeInt16LE(Math.round(8000 * Math.sin(i / 5)), i * 2);
    h.write('RIFF',0); h.writeUInt32LE(36 + d.length,4); h.write('WAVE',8); h.write('fmt ',12); h.writeUInt32LE(16,16);
    h.writeUInt16LE(1,20); h.writeUInt16LE(1,22); h.writeUInt32LE(16000,24); h.writeUInt32LE(32000,28); h.writeUInt16LE(2,32); h.writeUInt16LE(16,34);
    h.write('data',36); h.writeUInt32LE(d.length,40);
    fs.writeFileSync(out, Buffer.concat([h, d]));
  `);
  const cfg: EngineConfig = { id: 'cmd', kind: 'command', capabilities: ['tts'], command: process.execPath, args: [script, '{{text_file}}', '{{output}}', '{{language}}'], outputExt: 'wav', local: true, options: { language: 'en' } };
  const evil = 'Hello"; rm -rf / & echo pwned && del C:\\Windows `whoami` $(id)';
  const r = await new MediaEngine(cfg).speak({ text: evil });
  assert.equal(analyzeAudio(r.data).durationSec, evil.length / 20);
  await assert.rejects(new MediaEngine({ ...cfg, options: { language: 'xx' } }).speak({ text: 'x' }), /exited with code 3/);
  await assert.rejects(new MediaEngine({ ...cfg, command: 'definitely-not-installed-omni' }).speak({ text: 'x' }), /not found/);
});

const espeak = spawnSync('espeak-ng', ['--version']).status === 0;
test('REAL local engine: eSpeak NG preset produces checked speech', { skip: !espeak && 'espeak-ng not installed' }, async () => {
  const cfg: EngineConfig = { id: 'espeak', kind: 'command', capabilities: ['tts'], command: 'espeak-ng', args: ['-v', '{{language}}', '-s', '160', '-w', '{{output}}', '-f', '{{text_file}}'], outputExt: 'wav', local: true, options: { language: 'en-us' } };
  const r = await new MediaEngine(cfg).speak({ text: 'Omni Agent turns your ideas into ads, voices and 3D models.' });
  const a = analyzeAudio(r.data);
  assert.equal(a.format, 'wav');
  assert.ok(a.durationSec! > 2 && a.durationSec! < 8, `duration ${a.durationSec}`);
  assert.deepEqual(a.issues, []);
});

// ----------------------------------------------------------- media tools

class FakeEngine {
  calls: any[] = [];
  constructor(public cfg: EngineConfig) {}
  async generateImage(req: any) { this.calls.push(['image', req]); return { data: png(64, 64), ext: 'png' }; }
  async speak(req: any) { this.calls.push(['speak', req]); return { data: tone(Math.max(1, req.text.split(' ').length / 2.5)), ext: 'wav' }; }
  async cloneVoice(req: any) { this.calls.push(['clone', req]); return { voiceId: '', zeroShot: true }; }
  async imageTo3D() { return { data: buildReliefGlb({ width: 3, height: 3, values: Array(9).fill(0.5) }, undefined), ext: 'glb' }; }
}

async function mediaWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-media-'));
  await fs.mkdir(path.join(root, 'rec'));
  await fs.writeFile(path.join(root, 'rec', 'me.wav'), tone(12));
  await fs.writeFile(path.join(root, 'logo.png'), png(16, 16));
  return root;
}

function mediaHost(root: string, renders: MediaRender[], approvals: any[] = []) {
  const engine = new FakeEngine({ id: 'fake', kind: 'command', capabilities: ['image', 'tts', 'voice-clone'], local: true, label: 'Fake local engine' });
  const host: MediaHost = {
    root,
    isAutoApproved: () => false,
    approve: async (r) => { approvals.push(r); return true; },
    engine: async (cap, id) => (cap === 'image-to-3d' || (id && id !== 'fake') ? undefined : (engine as unknown as MediaEngine)),
    engineSummary: () => 'fake [image, tts, voice-clone]',
    renderMedia: async (req) => {
      renders.push(req);
      if (req.kind === 'carousel') return { ok: true, images: req.slides.map(() => `data:image/png;base64,${png(10, 10).toString('base64')}`) };
      if (req.kind === 'video') {
        const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from(req.audioDataUri ? 'A_OPUS' : 'V_VP9'), Buffer.alloc(4000, 7)]);
        return { ok: true, images: [`data:video/webm;codecs=vp9,opus;base64,${webm.toString('base64')}`], durationSec: req.scenes.reduce((a, s) => a + s.durationSec, 0) };
      }
      if (req.kind === 'heightmap') return { ok: true, heightmap: { width: 5, height: 4, values: Array.from({ length: 20 }, (_, i) => i / 19), texturePng: `data:image/png;base64,${png(5, 4).toString('base64')}` } };
      return { ok: true };
    },
  };
  return { host, engine };
}

test('voice tools: consent is mandatory; profile + consent record saved; zero-shot samples reused', async () => {
  const root = await mediaWorkspace();
  const renders: MediaRender[] = [];
  const approvals: any[] = [];
  const { host, engine } = mediaHost(root, renders, approvals);
  const reg = new ToolRegistry(createMediaTools(host, 'voice'));

  const noConsent = await reg.execute('clone_voice', JSON.stringify({ name: 'me', samples: ['rec/me.wav'], speaker_name: 'Sam', consent_statement: '', consent_confirmed: false }), {});
  assert.equal(noConsent.ok, false);
  assert.match(noConsent.output, /needs explicit consent/);
  assert.equal(engine.calls.length, 0, 'engine never called without consent');

  const ok = await reg.execute('clone_voice', JSON.stringify({ name: 'me', samples: ['rec/me.wav'], speaker_name: 'Sam', consent_statement: 'This is my own voice', consent_confirmed: true }), {});
  assert.equal(ok.ok, true, ok.output);
  assert.match(ok.output, /zero-shot.*Consent recorded/);
  assert.match(approvals[0].detail, /Consent: This is my own voice[\s\S]*Only clone voices you own/);
  const profiles = JSON.parse(await fs.readFile(path.join(root, '.omni', 'voices.json'), 'utf8'));
  assert.equal(profiles[0].consent.speaker, 'Sam');

  const sp = await reg.execute('speak', JSON.stringify({ text: 'Welcome to the summer sale, everything is half price this week', voice: 'me', save_as: 'out/vo.wav' }), {});
  assert.equal(sp.ok, true, sp.output);
  assert.match(sp.output, /Saved out\/vo\.wav[\s\S]*duration 4\.4s[\s\S]*Quality checks passed/);
  const speakCall = engine.calls.find((c) => c[0] === 'speak')[1];
  await reg.execute('speak', JSON.stringify({ text: 'Brew \\u0026 Co' }), {});
  assert.equal(engine.calls.filter((c) => c[0] === 'speak').at(-1)[1].text, 'Brew & Co', 'escaped text is decoded before speaking');
  assert.equal(speakCall.samples[0].name, 'me.wav', 'zero-shot sample passed to the engine');
  assert.equal(renders.at(-1)!.kind, 'audio');

  const short = await mediaWorkspace();
  await fs.writeFile(path.join(short, 'rec', 'tiny.wav'), tone(1));
  const reg2 = new ToolRegistry(createMediaTools(mediaHost(short, []).host, 'voice'));
  const tooShort = await reg2.execute('clone_voice', JSON.stringify({ name: 'x', samples: ['rec/tiny.wav'], speaker_name: 'Sam', consent_statement: 'mine', consent_confirmed: true }), {});
  assert.match(tooShort.output, /at least 3 s/);
});

test('3D tools: built-in relief fallback, mesh report, viewer', async () => {
  const root = await mediaWorkspace();
  const renders: MediaRender[] = [];
  const reg = new ToolRegistry(createMediaTools(mediaHost(root, renders).host, '3d'));
  const r = await reg.execute('image_to_3d', JSON.stringify({ image: 'logo.png', save_as: 'out/logo.glb', depth: 0.3 }), {});
  assert.equal(r.ok, true, r.output);
  assert.match(r.output, /Saved out\/logo\.glb[\s\S]*GLB: 1 mesh\(es\), 40 vertices[\s\S]*Mesh checks passed[\s\S]*built-in relief/);
  assert.deepEqual(renders.map((x) => x.kind), ['heightmap', 'model3d']);
  const insp = await reg.execute('inspect_3d', JSON.stringify({ path: 'out/logo.glb' }), {});
  assert.match(insp.output, /1 texture/);
  const notImg = await reg.execute('image_to_3d', JSON.stringify({ image: 'rec/me.wav' }), {});
  assert.match(notImg.output, /is not a PNG/);
});

test('ads tools: carousel with brand + generated image, video with voiceover', async () => {
  const root = await mediaWorkspace();
  const renders: MediaRender[] = [];
  const { host, engine } = mediaHost(root, renders);
  const reg = new ToolRegistry(createMediaTools(host, 'ads'));
  const c = await reg.execute('create_carousel', JSON.stringify({
    title: 'Summer Sale', platform: 'instagram', format: 'portrait',
    brand: { primary: '#0b3d91', secondary: '#1971c2', accent: '#ffd43b', logo: 'logo.png' },
    slides: [
      { headline: 'Summer is here', body: 'Fresh styles for sunny days.', image_prompt: 'sandals on a beach, golden hour' },
      { headline: '40% off sandals', body: 'This week only.' },
      { headline: 'Shop the sale', cta: 'Shop now' },
    ],
  }), {});
  assert.equal(c.ok, true, c.output);
  assert.match(c.output, /Created 3 slides \(1080×1350\) in media\/ads\/summer-sale\//);
  assert.match(c.output, /Checks passed/);
  assert.equal(engine.calls.filter((x) => x[0] === 'image').length, 1);
  for (const f of ['slide_01.png', 'slide_02.png', 'slide_03.png', 'slide_01.svg']) await fs.access(path.join(root, 'media', 'ads', 'summer-sale', f));
  const svg1 = await fs.readFile(path.join(root, 'media', 'ads', 'summer-sale', 'slide_01.svg'), 'utf8');
  assert.match(svg1, /data:image\/png;base64/, 'generated image + logo embedded');

  const v = await reg.execute('create_video', JSON.stringify({
    title: 'Sale Teaser', format: 'story',
    scenes: [{ headline: 'Summer sale', duration_sec: 1 }, { headline: '40% off', duration_sec: 1, cta: 'Shop now' }],
    voiceover_text: 'Summer sale. Forty percent off sandals, this week only. Shop now.',
  }), {});
  assert.equal(v.ok, true, v.output);
  assert.match(v.output, /Rendered media\/ads\/sale-teaser\/sale-teaser\.webm \(1080×1920/);
  assert.match(v.output, /stretched to fit the 4\.4s voiceover/);
  const vr = renders.find((x) => x.kind === 'video') as Extract<MediaRender, { kind: 'video' }>;
  assert.ok(vr.audioDataUri?.startsWith('data:audio/wav;base64,'));
  assert.ok(vr.scenes.reduce((a, s) => a + s.durationSec, 0) >= 4.4);
  await fs.access(path.join(root, 'media', 'ads', 'sale-teaser', 'voiceover.wav'));

  // No image engine: image_prompt slides are still produced (no photo), with a clear note; list text is joined.
  const noImg = mediaHost(root, []);
  noImg.host.engine = async () => undefined;
  const reg3 = new ToolRegistry(createMediaTools(noImg.host, 'ads'));
  const c3 = await reg3.execute('create_carousel', JSON.stringify({ title: 'No Photos', slides: [{ headline: 'Fresh beans', body: ['Roasted weekly', 'Shipped fast'], image_prompt: 'coffee beans' }, { headline: 'Order', cta: 'Go' }] }), {});
  assert.equal(c3.ok, true, c3.output);
  assert.match(c3.output, /Created 2 slides[\s\S]*No image engine is configured, so slides with image_prompt were made without a photo/);
  assert.match(await fs.readFile(path.join(root, 'media', 'ads', 'no-photos', 'slide_01.svg'), 'utf8'), /Roasted weekly Shipped fast/);
  // Real qwen3.5:4b slip: an invented engine name with no image engine at all → still works, with a note.
  const c4 = await reg3.execute('create_carousel', JSON.stringify({ title: 'Invented Engine', engine: 'dall-e-3', slides: [{ headline: 'Hi', image_prompt: 'coffee' }] }), {});
  assert.equal(c4.ok, true, c4.output);
  assert.match(c4.output, /No image engine named "dall-e-3" is configured, so slides/);
  // Real qwen3.5:4b slip: the speech engine passed as the image engine (host throws "cannot do image").
  noImg.host.engine = async (cap, id) => { if (id === 'espeak') throw new Error('Engine "espeak" cannot do image; it supports tts.'); return undefined; };
  const c6 = await reg3.execute('create_carousel', JSON.stringify({ title: 'Speech Engine', engine: 'espeak', slides: [{ headline: 'Hi', image_prompt: 'coffee' }] }), {});
  assert.equal(c6.ok, true, c6.output);
  // …but when real image engines exist, an unknown name is an error that lists them.
  const c5 = await reg.execute('create_carousel', JSON.stringify({ title: 'Wrong Engine', engine: 'dall-e-3', slides: [{ headline: 'Hi', image_prompt: 'coffee' }] }), {});
  assert.equal(c5.ok, false);
  assert.match(c5.output, /No image engine named "dall-e-3"[\s\S]*Configured:/);

  const copy = await reg.execute('check_ad_copy', JSON.stringify({ platform: 'x', fields: { text: 'Big summer sale!' } }), {});
  assert.match(copy.output, /X \(Twitter\) post: 0 failing/);
});

test('imageInfo reads PNG/JPEG/GIF sizes', () => {
  assert.deepEqual(imageInfo(png(33, 21)), { format: 'png', width: 33, height: 21 });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x02, 0x58, 0x03, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(imageInfo(jpeg), { format: 'jpeg', width: 600, height: 300 });
  assert.equal(imageInfo(Buffer.from('nope')), undefined);
});

test('END-TO-END ads mode through the agent loop: check copy → fix → carousel', async () => {
  const root = await mediaWorkspace();
  const { host } = mediaHost(root, []);
  const tools = createWorkspaceTools(host, 'ads');
  createMediaTools(host, 'ads').forEach((t) => tools.add(t));
  class Scripted implements LLMProvider {
    n = 0;
    async chat(req: ChatRequest): Promise<ChatResult> {
      this.n++;
      if (this.n === 1) return { content: '', toolCalls: [{ id: '1', name: 'check_ad_copy', arguments: JSON.stringify({ platform: 'google_search', fields: { headline: 'The Best Yoga App In The Whole World', description: 'Guided yoga in 10 minutes a day.' } }) }] };
      if (this.n === 2) {
        assert.match(req.messages.at(-1)!.content, /✗ headline \(36\/30\): too long/);
        return { content: '', toolCalls: [{ id: '2', name: 'check_ad_copy', arguments: JSON.stringify({ platform: 'google_search', fields: { headline: 'Yoga in 10 Minutes a Day', description: 'Guided yoga in 10 minutes a day.' } }) }] };
      }
      if (this.n === 3) {
        assert.match(req.messages.at(-1)!.content, /0 failing/);
        return { content: '', toolCalls: [{ id: '3', name: 'create_carousel', arguments: JSON.stringify({ title: 'Yoga', platform: 'meta', slides: [{ headline: 'Yoga in 10 minutes' }, { headline: 'Start free', cta: 'Try it' }] }) }] };
      }
      return { content: 'Done: copy passes checks and the carousel is in media/ads/yoga.', toolCalls: [] };
    }
    async listModels() { return []; }
  }
  const stats = await new Agent().run('Make a Google ad and a carousel for our yoga app', {
    provider: new Scripted(), config: { id: 'x', kind: 'openai-compatible', baseUrl: '', model: 'x' }, tools, systemPrompt: 's', maxSteps: 8,
  });
  assert.equal(stats.toolErrors, 0);
  assert.equal(stats.toolCalls, 3);
  await fs.access(path.join(root, 'media', 'ads', 'yoga', 'slide_02.png'));
});

test('engines: slow jobs are not cut off by the default 300 s fetch timeout (own agent, timeouts configurable)', async () => {
  const image = png();
  const srv = await startServer((_req, res) => {
    // Simulates a slow local engine: headers arrive only after the job is done.
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: image.toString('base64') }] }));
    }, 3500); // undici checks timeouts with ~1 s granularity, so keep wide margins
  });
  const saved = { ...engineHttp };
  try {
    const e = new MediaEngine({ id: 'slow', kind: 'openai-images', baseUrl: `${srv.url}/v1`, local: true });
    engineHttp.headersTimeoutMs = 1000; // shorter than the job → must fail (proves the agent is used)
    await assert.rejects(e.generateImage({ prompt: 'x', width: 512, height: 512 }), /Cannot reach|timeout|Headers/i);
    engineHttp.headersTimeoutMs = 0; // default: unlimited → succeeds
    assert.deepEqual((await e.generateImage({ prompt: 'x', width: 512, height: 512 })).data, image);
  } finally {
    Object.assign(engineHttp, saved);
    await srv.close();
  }
});
