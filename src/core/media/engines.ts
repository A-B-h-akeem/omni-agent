import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Agent } from 'undici';
import { ProviderError } from '../types';

/**
 * Media jobs (local 3D, video, large images) can take longer than Node's default 300 s
 * headers timeout. Engine requests use their own agent; cancellation still works through
 * the AbortSignal. The global dispatcher is left alone (the extension host is shared).
 */
export const engineHttp = { headersTimeoutMs: 0, bodyTimeoutMs: 0 };
let agent: { a: Agent; h: number; b: number } | undefined;
function dispatcher(): Agent {
  if (!agent || agent.h !== engineHttp.headersTimeoutMs || agent.b !== engineHttp.bodyTimeoutMs) {
    agent = { a: new Agent({ headersTimeout: engineHttp.headersTimeoutMs, bodyTimeout: engineHttp.bodyTimeoutMs, connectTimeout: 30_000 }), h: engineHttp.headersTimeoutMs, b: engineHttp.bodyTimeoutMs };
  }
  return agent.a;
}

/*
 * Media engines: dedicated models/services for things a chat LLM cannot do
 * (images, speech, voice cloning, 2D→3D, video). Each engine is local or
 * remote; "http" and "command" adapters plug in ANY other server or CLI.
 */

export type Capability = 'image' | 'tts' | 'voice-clone' | 'image-to-3d' | 'video';
export type EngineKind = 'openai-images' | 'a1111' | 'stability' | 'openai-speech' | 'elevenlabs' | 'xtts' | 'meshy' | 'http' | 'command';

export const KIND_CAPS: Record<EngineKind, Capability[]> = {
  'openai-images': ['image'],
  a1111: ['image'],
  stability: ['image', 'image-to-3d'],
  'openai-speech': ['tts'],
  elevenlabs: ['tts', 'voice-clone'],
  xtts: ['tts', 'voice-clone'],
  meshy: ['image-to-3d'],
  http: [],
  command: [],
};

export interface HttpTemplate {
  method?: 'GET' | 'POST' | 'PUT';
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** json (default) or multipart (values "@image" / "@voice_sample" attach files). */
  bodyType?: 'json' | 'multipart';
}

export interface ResponseSpec {
  /** binary: the body is the file. json: read base64 from `field` or a download URL from `urlField`. */
  type: 'binary' | 'json';
  field?: string;
  urlField?: string;
  ext?: string;
}

export interface PollSpec {
  idField: string;
  request: HttpTemplate;
  statusField: string;
  doneValues: string[];
  failValues?: string[];
  errorField?: string;
  result: ResponseSpec;
  intervalSec?: number;
  timeoutSec?: number;
}

export interface EngineConfig {
  id: string;
  label?: string;
  kind: EngineKind;
  /** Required for http/command engines; others are implied by kind. */
  capabilities?: Capability[];
  baseUrl?: string;
  model?: string;
  local?: boolean;
  requiresKey?: boolean;
  /** Free-form defaults: voice, language, steps, sizes… */
  options?: Record<string, any>;
  // http
  request?: HttpTemplate;
  response?: ResponseSpec;
  poll?: PollSpec;
  // command
  command?: string;
  args?: string[];
  outputExt?: string;
  timeoutSec?: number;
}

export interface FileInput {
  name: string;
  data: Buffer;
  mime?: string;
}

export interface MediaResult {
  data: Buffer;
  ext: string;
  meta?: Record<string, unknown>;
}

export interface ImageRequest { prompt: string; negativePrompt?: string; width: number; height: number; seed?: number }
export interface SpeechRequest { text: string; voiceId?: string; samples?: FileInput[]; language?: string }
export interface CloneRequest { name: string; samples: FileInput[]; description?: string }
export interface To3DRequest { image: FileInput; prompt?: string }
export interface VideoRequest { prompt: string; image?: FileInput; durationSec?: number; width: number; height: number }

export function engineCaps(cfg: EngineConfig): Capability[] {
  return cfg.kind === 'http' || cfg.kind === 'command' ? cfg.capabilities ?? [] : KIND_CAPS[cfg.kind] ?? [];
}

export class MediaEngine {
  constructor(public cfg: EngineConfig, private apiKey?: string, private log: (m: string) => void = () => {}) {}

  get caps(): Capability[] {
    return engineCaps(this.cfg);
  }

  private need(cap: Capability) {
    if (!this.caps.includes(cap)) throw new Error(`Engine "${this.cfg.label ?? this.cfg.id}" cannot do ${cap} (it supports: ${this.caps.join(', ') || 'nothing configured'}).`);
  }

  private base(def: string): string {
    return (this.cfg.baseUrl || def).replace(/\/+$/, '');
  }

  // ------------------------------------------------------------- image
  async generateImage(req: ImageRequest, signal?: AbortSignal): Promise<MediaResult> {
    this.need('image');
    const o = this.cfg.options ?? {};
    switch (this.cfg.kind) {
      case 'openai-images': {
        const model = this.cfg.model || 'gpt-image-1';
        const body: Record<string, unknown> = { model, prompt: req.prompt, n: 1, size: snapSize(req.width, req.height, o.sizes ?? (model.startsWith('dall-e-3') ? ['1024x1024', '1792x1024', '1024x1792'] : ['1024x1024', '1536x1024', '1024x1536'])) };
        if (model.startsWith('dall-e')) body.response_format = 'b64_json';
        if (o.quality) body.quality = o.quality;
        const j = await this.json(`${this.base('https://api.openai.com/v1')}/images/generations`, body, signal);
        const item = j?.data?.[0];
        if (item?.b64_json) return { data: Buffer.from(item.b64_json, 'base64'), ext: 'png', meta: { revised_prompt: item.revised_prompt } };
        if (item?.url) return { data: await download(item.url, signal), ext: 'png' };
        throw new ProviderError('Image API returned no image');
      }
      case 'a1111': {
        const scale = Math.min(1, (o.maxSide ?? 1024) / Math.max(req.width, req.height));
        const j = await this.json(`${this.base('http://127.0.0.1:7860')}/sdapi/v1/txt2img`, {
          prompt: req.prompt,
          negative_prompt: req.negativePrompt ?? o.negative_prompt ?? '',
          width: Math.round((req.width * scale) / 8) * 8,
          height: Math.round((req.height * scale) / 8) * 8,
          steps: o.steps ?? 25,
          cfg_scale: o.cfg_scale ?? 6,
          sampler_name: o.sampler ?? undefined,
          seed: req.seed ?? -1,
        }, signal);
        if (!j?.images?.[0]) throw new ProviderError('Stable Diffusion WebUI returned no image');
        return { data: Buffer.from(String(j.images[0]).replace(/^data:image\/\w+;base64,/, ''), 'base64'), ext: 'png' };
      }
      case 'stability': {
        const form = new FormData();
        form.append('prompt', req.prompt);
        if (req.negativePrompt) form.append('negative_prompt', req.negativePrompt);
        form.append('aspect_ratio', nearestAspect(req.width, req.height));
        form.append('output_format', 'png');
        if (req.seed !== undefined) form.append('seed', String(req.seed));
        const res = await this.fetchOk(`${this.base('https://api.stability.ai')}/v2beta/stable-image/generate/${this.cfg.model || 'core'}`, { method: 'POST', body: form, headers: { accept: 'image/*' } }, signal);
        return { data: Buffer.from(await res.arrayBuffer()), ext: 'png' };
      }
      default:
        return this.generic({ prompt: req.prompt, negative_prompt: req.negativePrompt ?? '', width: req.width, height: req.height, seed: req.seed ?? '' }, {}, 'png', signal);
    }
  }

  // ------------------------------------------------------------ speech
  async speak(req: SpeechRequest, signal?: AbortSignal): Promise<MediaResult> {
    this.need('tts');
    const o = this.cfg.options ?? {};
    switch (this.cfg.kind) {
      case 'openai-speech': {
        const res = await this.fetchOk(`${this.base('https://api.openai.com/v1')}/audio/speech`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: this.cfg.model || 'tts-1', input: req.text, voice: req.voiceId || o.voice || 'alloy', response_format: o.format ?? 'wav', speed: o.speed }),
        }, signal);
        return { data: Buffer.from(await res.arrayBuffer()), ext: o.format ?? 'wav' };
      }
      case 'elevenlabs': {
        const voice = req.voiceId || o.voice;
        if (!voice) throw new Error('ElevenLabs needs a voice id: clone a voice first or set options.voice.');
        const res = await this.fetchOk(`${this.base('https://api.elevenlabs.io')}/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=${o.output_format ?? 'mp3_44100_128'}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'audio/mpeg' },
          body: JSON.stringify({ text: req.text, model_id: this.cfg.model || 'eleven_multilingual_v2', voice_settings: o.voice_settings }),
        }, signal);
        return { data: Buffer.from(await res.arrayBuffer()), ext: 'mp3' };
      }
      case 'xtts': {
        const speaker = req.voiceId || o.voice;
        if (!speaker) throw new Error('XTTS needs a speaker: clone a voice first (uploads a sample) or set options.voice.');
        const res = await this.fetchOk(`${this.base('http://127.0.0.1:8020')}/tts_to_audio/`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: req.text, speaker_wav: speaker, language: req.language || o.language || 'en' }),
        }, signal);
        return { data: Buffer.from(await res.arrayBuffer()), ext: 'wav' };
      }
      default: {
        const sample = req.samples?.[0];
        return this.generic(
          { text: req.text, voice: req.voiceId || o.voice || '', language: req.language || o.language || 'en' },
          sample ? { voice_sample: sample } : {},
          'wav',
          signal,
        );
      }
    }
  }

  /** Create a reusable voice from samples. Returns the id to pass to speak(). */
  async cloneVoice(req: CloneRequest, signal?: AbortSignal): Promise<{ voiceId: string; zeroShot: boolean }> {
    this.need('voice-clone');
    if (!req.samples.length) throw new Error('At least one voice sample is required.');
    switch (this.cfg.kind) {
      case 'elevenlabs': {
        const form = new FormData();
        form.append('name', req.name);
        if (req.description) form.append('description', req.description);
        for (const s of req.samples) form.append('files', new Blob([new Uint8Array(s.data)], { type: s.mime ?? mimeFor(s.name) }), s.name);
        const res = await this.fetchOk(`${this.base('https://api.elevenlabs.io')}/v1/voices/add`, { method: 'POST', body: form }, signal);
        const j: any = await res.json();
        if (!j.voice_id) throw new ProviderError('ElevenLabs did not return a voice_id');
        return { voiceId: j.voice_id, zeroShot: false };
      }
      case 'xtts': {
        const s = req.samples[0];
        const file = `${req.name.replace(/[^\w-]+/g, '_')}.wav`;
        const form = new FormData();
        form.append('wavFile', new Blob([new Uint8Array(s.data)], { type: 'audio/wav' }), file);
        await this.fetchOk(`${this.base('http://127.0.0.1:8020')}/upload_sample`, { method: 'POST', body: form }, signal);
        return { voiceId: file.replace(/\.wav$/, ''), zeroShot: false };
      }
      default:
        // Generic engines clone "zero-shot": the sample is sent with every speak() call.
        return { voiceId: '', zeroShot: true };
    }
  }

  // ---------------------------------------------------------------- 3D
  async imageTo3D(req: To3DRequest, signal?: AbortSignal, onProgress?: (p: string) => void): Promise<MediaResult> {
    this.need('image-to-3d');
    const o = this.cfg.options ?? {};
    switch (this.cfg.kind) {
      case 'stability': {
        const form = new FormData();
        form.append('image', new Blob([new Uint8Array(req.image.data)], { type: req.image.mime ?? mimeFor(req.image.name) }), req.image.name);
        if (o.texture_resolution) form.append('texture_resolution', String(o.texture_resolution));
        const res = await this.fetchOk(`${this.base('https://api.stability.ai')}/v2beta/3d/${o.model3d || 'stable-fast-3d'}`, { method: 'POST', body: form }, signal);
        return { data: Buffer.from(await res.arrayBuffer()), ext: 'glb' };
      }
      case 'meshy': {
        const base = this.base('https://api.meshy.ai');
        const dataUri = `data:${req.image.mime ?? mimeFor(req.image.name)};base64,${req.image.data.toString('base64')}`;
        const created = await this.json(`${base}/openapi/v1/image-to-3d`, { image_url: dataUri, should_texture: o.should_texture ?? true, enable_pbr: o.enable_pbr ?? false, ai_model: this.cfg.model }, signal);
        const id = created?.result;
        if (!id) throw new ProviderError('Meshy did not return a task id');
        const deadline = Date.now() + (this.cfg.timeoutSec ?? 900) * 1000;
        while (true) {
          await sleep((o.poll_interval_sec ?? 5) * 1000, signal);
          const t: any = await (await this.fetchOk(`${base}/openapi/v1/image-to-3d/${id}`, {}, signal)).json();
          onProgress?.(`${t.status} ${t.progress ?? ''}%`);
          if (t.status === 'SUCCEEDED') {
            const url = t.model_urls?.glb;
            if (!url) throw new ProviderError('Meshy task finished without a GLB url');
            return { data: await download(url, signal), ext: 'glb', meta: { task: id } };
          }
          if (t.status === 'FAILED' || t.status === 'CANCELED' || t.status === 'EXPIRED') throw new ProviderError(`Meshy task ${t.status}: ${t.task_error?.message ?? ''}`);
          if (Date.now() > deadline) throw new ProviderError(`Meshy task ${id} did not finish in time`);
        }
      }
      default:
        return this.generic({ prompt: req.prompt ?? '' }, { image: req.image }, this.cfg.outputExt ?? 'glb', signal, onProgress);
    }
  }

  // ------------------------------------------------------------- video
  async generateVideo(req: VideoRequest, signal?: AbortSignal, onProgress?: (p: string) => void): Promise<MediaResult> {
    this.need('video');
    return this.generic(
      { prompt: req.prompt, duration: req.durationSec ?? 5, width: req.width, height: req.height },
      req.image ? { image: req.image } : {},
      this.cfg.outputExt ?? 'mp4',
      signal,
      onProgress,
    );
  }

  // ------------------------------------------------------- generic paths
  private async generic(vars: Record<string, unknown>, files: Record<string, FileInput>, defExt: string, signal?: AbortSignal, onProgress?: (p: string) => void): Promise<MediaResult> {
    if (this.cfg.kind === 'command') return runCommandEngine(this.cfg, vars, files, defExt, signal, this.log);
    if (this.cfg.kind !== 'http') throw new Error(`Engine kind "${this.cfg.kind}" does not support this operation.`);
    if (!this.cfg.request || !this.cfg.response && !this.cfg.poll) throw new Error('http engine needs "request" and "response" (or "poll") settings.');
    const allVars = { ...this.cfg.options, ...vars, model: this.cfg.model ?? '', api_key: this.apiKey ?? '', ...fileVars(files) };
    const res = await this.sendTemplate(this.cfg.request, allVars, files, signal);
    if (this.cfg.poll) {
      const first: any = await res.json();
      const id = getPath(first, this.cfg.poll.idField);
      if (id === undefined) throw new ProviderError(`Response has no "${this.cfg.poll.idField}" to poll: ${JSON.stringify(first).slice(0, 300)}`);
      const deadline = Date.now() + (this.cfg.poll.timeoutSec ?? 900) * 1000;
      while (true) {
        await sleep((this.cfg.poll.intervalSec ?? 3) * 1000, signal);
        const pr = await this.sendTemplate(this.cfg.poll.request, { ...allVars, id }, {}, signal);
        const j: any = await pr.json();
        const status = String(getPath(j, this.cfg.poll.statusField));
        onProgress?.(status);
        if (this.cfg.poll.doneValues.includes(status)) return this.extract(j, this.cfg.poll.result, defExt, signal);
        if (this.cfg.poll.failValues?.includes(status)) throw new ProviderError(`Job ${id} failed (${status}): ${String(getPath(j, this.cfg.poll.errorField ?? 'error') ?? '')}`);
        if (Date.now() > deadline) throw new ProviderError(`Job ${id} did not finish in time (last status ${status}).`);
      }
    }
    return this.extract(this.cfg.response!.type === 'binary' ? res : await res.json(), this.cfg.response!, defExt, signal);
  }

  private async extract(src: any, spec: ResponseSpec, defExt: string, signal?: AbortSignal): Promise<MediaResult> {
    const ext = spec.ext ?? defExt;
    if (spec.type === 'binary') return { data: Buffer.from(await (src as Response).arrayBuffer()), ext };
    if (spec.field) {
      const v = getPath(src, spec.field);
      if (typeof v !== 'string') throw new ProviderError(`Response field "${spec.field}" is missing: ${JSON.stringify(src).slice(0, 300)}`);
      return { data: Buffer.from(v.replace(/^data:[^;]+;base64,/, ''), 'base64'), ext };
    }
    if (spec.urlField) {
      const u = getPath(src, spec.urlField);
      if (typeof u !== 'string') throw new ProviderError(`Response field "${spec.urlField}" is missing: ${JSON.stringify(src).slice(0, 300)}`);
      return { data: await download(u, signal), ext };
    }
    throw new Error('response needs "field" or "urlField" when type is json');
  }

  private async sendTemplate(t: HttpTemplate, vars: Record<string, unknown>, files: Record<string, FileInput>, signal?: AbortSignal): Promise<Response> {
    const url = String(fill(t.url, vars));
    const headers = fill(t.headers ?? {}, vars) as Record<string, string>;
    const init: RequestInit = { method: t.method ?? (t.body !== undefined ? 'POST' : 'GET'), headers: { ...headers } };
    if (t.body !== undefined) {
      if (t.bodyType === 'multipart') {
        const form = new FormData();
        for (const [k, v] of Object.entries(t.body as Record<string, unknown>)) {
          if (typeof v === 'string' && v.startsWith('@')) {
            const f = files[v.slice(1)];
            if (f) form.append(k, new Blob([new Uint8Array(f.data)], { type: f.mime ?? mimeFor(f.name) }), f.name);
          } else form.append(k, String(fill(v, vars)));
        }
        init.body = form;
      } else {
        (init.headers as Record<string, string>)['content-type'] = 'application/json';
        init.body = JSON.stringify(fill(t.body, vars));
      }
    }
    return this.fetchOk(url, init, signal, true);
  }

  // ------------------------------------------------------------ helpers
  private authHeaders(): Record<string, string> {
    if (!this.apiKey) return {};
    if (this.cfg.kind === 'elevenlabs') return { 'xi-api-key': this.apiKey };
    if (this.cfg.kind === 'http') return {}; // templates place {{api_key}} themselves
    return { authorization: `Bearer ${this.apiKey}` };
  }

  private async json(url: string, body: unknown, signal?: AbortSignal): Promise<any> {
    const res = await this.fetchOk(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, signal);
    return res.json();
  }

  private async fetchOk(url: string, init: RequestInit, signal?: AbortSignal, raw = false): Promise<Response> {
    const headers = { ...(raw ? {} : this.authHeaders()), ...(init.headers as Record<string, string> | undefined) };
    let res: Response;
    try {
      res = await fetch(url, { ...init, headers, signal, dispatcher: dispatcher() } as RequestInit);
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      throw new ProviderError(`Cannot reach ${url} (${(err as any)?.cause?.code ?? (err as Error).message}). ${this.cfg.local ? 'Is the local engine running?' : ''}`.trim());
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = text.slice(0, 400);
      try {
        const j = JSON.parse(text);
        msg = j?.error?.message ?? j?.detail?.message ?? j?.detail ?? j?.message ?? j?.errors?.join?.('; ') ?? msg;
        if (typeof msg !== 'string') msg = JSON.stringify(msg);
      } catch { /* not JSON */ }
      throw new ProviderError(`HTTP ${res.status} from ${url}: ${msg}`, res.status, text);
    }
    return res;
  }
}

// ---------------------------------------------------------------- command

async function runCommandEngine(cfg: EngineConfig, vars: Record<string, unknown>, files: Record<string, FileInput>, defExt: string, signal: AbortSignal | undefined, log: (m: string) => void): Promise<MediaResult> {
  if (!cfg.command) throw new Error('command engine needs "command" (an executable) and "args".');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-engine-'));
  const ext = cfg.outputExt ?? defExt;
  const output = path.join(dir, `output.${ext}`);
  const fileArgs: Record<string, string> = {};
  for (const [k, f] of Object.entries(files)) {
    const p = path.join(dir, `${k}${path.extname(f.name) || ''}`);
    await fs.writeFile(p, f.data);
    fileArgs[k] = p;
  }
  const textFile = path.join(dir, 'input.txt');
  await fs.writeFile(textFile, String(vars.text ?? vars.prompt ?? ''), 'utf8');
  const all = { ...cfg.options, ...vars, model: cfg.model ?? '', output, output_dir: dir, text_file: textFile, input: fileArgs.image ?? '', ...fileArgs };
  // Arguments are passed as an array (no shell), so text from the model cannot inject commands.
  const args = (cfg.args ?? []).map((a) => String(fill(a, all)));
  const { spawn } = require('cross-spawn') as { spawn: typeof import('node:child_process').spawn };
  log(`engine ${cfg.id}: ${cfg.command} ${args.map((a) => (a.length > 60 ? a.slice(0, 57) + '…' : a)).join(' ')}`);
  const { code, out } = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    const child = spawn(cfg.command!, args, { cwd: dir, windowsHide: true });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out = (out + d.toString()).slice(-8000)));
    child.stderr?.on('data', (d: Buffer) => (out = (out + d.toString()).slice(-8000)));
    const timer = setTimeout(() => child.kill('SIGKILL'), (cfg.timeoutSec ?? 600) * 1000);
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? `Engine command not found: "${cfg.command}". Install it or fix the path.` : e.message));
    });
    child.on('close', (c: number | null) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code: c, out });
    });
  });
  try {
    if (code !== 0) throw new Error(`Engine command exited with code ${code}:\n${out.trim().slice(-2000)}`);
    let file = output;
    try {
      await fs.access(file);
    } catch {
      // Tools that pick their own file name: take the newest matching file in the output dir.
      const entries = await fs.readdir(dir, { recursive: true } as any) as unknown as string[];
      const candidates = entries.map((e) => path.join(dir, e)).filter((p) => p.toLowerCase().endsWith(`.${ext}`));
      const stats = await Promise.all(candidates.map(async (p) => ({ p, t: (await fs.stat(p)).mtimeMs })));
      const newest = stats.sort((a, b) => b.t - a.t)[0];
      if (!newest) throw new Error(`Engine finished but produced no .${ext} file.\n${out.trim().slice(-1000)}`);
      file = newest.p;
    }
    return { data: await fs.readFile(file), ext };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ----------------------------------------------------------------- helpers

/** Replace {{name}} placeholders. A string that is exactly "{{name}}" keeps the value's type. */
export function fill(v: unknown, vars: Record<string, unknown>): unknown {
  if (typeof v === 'string') {
    const whole = /^\{\{(\w+)\}\}$/.exec(v);
    if (whole) return vars[whole[1]] ?? '';
    return v.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? ''));
  }
  if (Array.isArray(v)) return v.map((x) => fill(x, vars));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, vars)]));
  return v;
}

function fileVars(files: Record<string, FileInput>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, f] of Object.entries(files)) {
    out[`${k}_base64`] = f.data.toString('base64');
    out[`${k}_data_uri`] = `data:${f.mime ?? mimeFor(f.name)};base64,${f.data.toString('base64')}`;
    out[`${k}_name`] = f.name;
  }
  return out;
}

export function getPath(obj: any, p: string | undefined): any {
  if (!p) return undefined;
  return p.split('.').reduce((o, k) => (o == null ? undefined : o[/^\d+$/.test(k) ? Number(k) : k]), obj);
}

export function mimeFor(name: string): string {
  const ext = path.extname(name).toLowerCase();
  return ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.webm': 'audio/webm', '.glb': 'model/gltf-binary' } as Record<string, string>)[ext] ?? 'application/octet-stream';
}

export function snapSize(w: number, h: number, sizes: string[]): string {
  const target = w / h;
  return sizes.reduce((best, s) => {
    const [a, b] = s.split('x').map(Number);
    const [ba, bb] = best.split('x').map(Number);
    return Math.abs(Math.log(a / b / target)) < Math.abs(Math.log(ba / bb / target)) ? s : best;
  });
}

const ASPECTS = ['21:9', '16:9', '3:2', '5:4', '1:1', '4:5', '2:3', '9:16', '9:21'];
export function nearestAspect(w: number, h: number): string {
  const r = Math.log(w / h);
  return ASPECTS.reduce((best, a) => {
    const [x, y] = a.split(':').map(Number);
    const [bx, by] = best.split(':').map(Number);
    return Math.abs(Math.log(x / y) - r) < Math.abs(Math.log(bx / by) - r) ? a : best;
  });
}

export async function download(url: string, signal?: AbortSignal): Promise<Buffer> {
  const res = await fetch(url, { signal, dispatcher: dispatcher() } as RequestInit);
  if (!res.ok) throw new ProviderError(`Download failed: HTTP ${res.status} from ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      const e = new Error('aborted');
      e.name = 'AbortError';
      reject(e);
    }, { once: true });
  });
}

/** Presets offered by "Add Media Engine". */
export interface EnginePreset {
  key: string;
  label: string;
  detail: string;
  cfg: Omit<EngineConfig, 'id'>;
}

export const ENGINE_PRESETS: EnginePreset[] = [
  // ---- Omni Agent's bundled local servers (resources/engines; see docs/LOCAL_ENGINES.md) ----
  { key: 'omni-kokoro', label: 'Omni local voice server — Kokoro speech (recommended TTS)', detail: 'python resources/engines/voice_server.py · Apache-2.0 · natural, very fast', cfg: { kind: 'openai-speech', baseUrl: 'http://127.0.0.1:8020/v1', model: 'kokoro', local: true, options: { voice: 'af_heart' } } },
  { key: 'omni-chatterbox', label: 'Omni local voice server — Chatterbox cloning (recommended, commercial-friendly)', detail: 'voice_server.py --clone-backend chatterbox --port 8021 · MIT · watermarked output', cfg: { kind: 'xtts', baseUrl: 'http://127.0.0.1:8021', local: true } },
  { key: 'omni-xtts', label: 'Omni local voice server — XTTS-v2 cloning', detail: 'voice_server.py --clone-backend xtts · non-commercial licence (CPML)', cfg: { kind: 'xtts', baseUrl: 'http://127.0.0.1:8020', local: true, options: { language: 'en' } } },
  { key: 'omni-image', label: 'Omni local image server — SD-Turbo / SDXL-Turbo', detail: 'python resources/engines/image_server.py · ~1.5 s per image on an 8 GB GPU', cfg: { kind: 'openai-images', baseUrl: 'http://127.0.0.1:7861/v1', model: 'stabilityai/sd-turbo', local: true, options: { sizes: ['512x512', '448x576', '640x384'] } } },
  { key: 'omni-triposr', label: 'Omni local 3D server — TripoSR image → 3D (recommended)', detail: 'python resources/engines/triposr_server.py · MIT · ~5 s per model', cfg: { kind: 'http', capabilities: ['image-to-3d'], local: true, request: { url: 'http://127.0.0.1:8031/generate', bodyType: 'multipart', body: { image: '@image' } }, response: { type: 'binary', ext: 'glb' } } },
  // ---- local ----
  { key: 'a1111', label: 'Stable Diffusion WebUI (Automatic1111 / Forge / SD.Next)', detail: 'Local images · start with --api · http://127.0.0.1:7860', cfg: { kind: 'a1111', baseUrl: 'http://127.0.0.1:7860', local: true } },
  { key: 'localai-images', label: 'LocalAI / any OpenAI-compatible image server', detail: 'Local images · /v1/images/generations', cfg: { kind: 'openai-images', baseUrl: 'http://127.0.0.1:8080/v1', model: 'stablediffusion', local: true } },
  { key: 'xtts', label: 'XTTS-v2 (xtts-api-server)', detail: 'Local voice cloning + speech · http://127.0.0.1:8020', cfg: { kind: 'xtts', baseUrl: 'http://127.0.0.1:8020', local: true, options: { language: 'en' } } },
  { key: 'kokoro', label: 'Kokoro / openedai-speech / any OpenAI-compatible TTS', detail: 'Local speech · /v1/audio/speech', cfg: { kind: 'openai-speech', baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', local: true, options: { voice: 'af_heart' } } },
  { key: 'espeak', label: 'eSpeak NG (command line)', detail: 'Local robotic TTS, no GPU, very small · good for drafts', cfg: { kind: 'command', capabilities: ['tts'], command: 'espeak-ng', args: ['-v', '{{language}}', '-s', '160', '-w', '{{output}}', '-f', '{{text_file}}'], outputExt: 'wav', local: true, options: { language: 'en-us' } } },
  { key: 'http', label: 'Custom HTTP engine (any local or remote API)', detail: 'Configure request/response templates in settings.json', cfg: { kind: 'http', capabilities: [], local: true } },
  { key: 'command', label: 'Custom command-line engine (TripoSR, Hunyuan3D, F5-TTS, ffmpeg…)', detail: 'Any local program; configure command + args in settings.json', cfg: { kind: 'command', capabilities: [], local: true } },
  // ---- remote ----
  { key: 'openai-images', label: 'OpenAI Images (gpt-image-1 / DALL·E 3)', detail: 'API key', cfg: { kind: 'openai-images', baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-1', requiresKey: true } },
  { key: 'openai-speech', label: 'OpenAI Text-to-Speech', detail: 'API key', cfg: { kind: 'openai-speech', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini-tts', requiresKey: true, options: { voice: 'alloy' } } },
  { key: 'stability', label: 'Stability AI (images + Stable Fast 3D)', detail: 'API key', cfg: { kind: 'stability', baseUrl: 'https://api.stability.ai', model: 'core', requiresKey: true } },
  { key: 'elevenlabs', label: 'ElevenLabs (voice cloning + speech)', detail: 'API key', cfg: { kind: 'elevenlabs', baseUrl: 'https://api.elevenlabs.io', model: 'eleven_multilingual_v2', requiresKey: true } },
  { key: 'meshy', label: 'Meshy (image → 3D)', detail: 'API key', cfg: { kind: 'meshy', baseUrl: 'https://api.meshy.ai', requiresKey: true } },
];
