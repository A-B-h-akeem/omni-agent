import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { DataToolHost } from '../data/dataTools';
import { Tool } from '../tools/registry';
import { resolveInWorkspace } from '../tools/workspaceTools';
import { Brand, checkAdCopy, composeSlide, PLATFORMS, resolveFormat, SlideInput } from './ads';
import { analyzeAudio, formatAudioReport } from './audio';
import { Capability, FileInput, MediaEngine, mimeFor } from './engines';
import { analyzeModel, buildReliefGlb, formatModelReport, HeightMap } from './model3d';

export type MediaRender =
  | { kind: 'image'; title: string; dataUri: string; caption?: string }
  | { kind: 'audio'; title: string; dataUri: string; caption?: string }
  | { kind: 'model3d'; title: string; dataUri: string; caption?: string }
  | { kind: 'carousel'; title: string; slides: { svg: string; width: number; height: number }[] }
  | { kind: 'video'; title: string; width: number; height: number; scenes: { svg: string; durationSec: number }[]; audioDataUri?: string; fps?: number }
  | { kind: 'heightmap'; title: string; dataUri: string; maxSide: number };

export interface MediaRenderResult {
  ok: boolean;
  error?: string;
  /** carousel: PNG data URLs per slide; video: [webm data URL] */
  images?: string[];
  heightmap?: HeightMap & { texturePng: string };
  durationSec?: number;
  audioMode?: string;
  container?: 'webm' | 'mkv';
}

export interface MediaHost extends DataToolHost {
  /** Resolve an engine for a capability (explicit id, the configured default, or the first that can). */
  engine(cap: Capability, id?: string): Promise<MediaEngine | undefined>;
  /** Short list for error messages / list tools. */
  engineSummary(): string;
  renderMedia?(req: MediaRender): Promise<MediaRenderResult>;
}

export interface VoiceProfile {
  name: string;
  engineId: string;
  voiceId: string;
  zeroShot: boolean;
  samples: string[];
  createdAt: string;
  consent: { speaker: string; statement: string; confirmedAt: string };
}

const VOICES_FILE = '.omni/voices.json';

export function createMediaTools(host: MediaHost, mode: 'voice' | '3d' | 'ads'): Tool[] {
  const t: Tool[] = [];
  if (mode === 'voice') t.push(cloneVoice(host), listVoices(host), speak(host), analyzeAudioTool(host));
  if (mode === '3d') t.push(generateImage(host), imageTo3D(host), inspect3D(host), show3D(host));
  if (mode === 'ads') t.push(checkCopy(), generateImage(host), createCarousel(host), createVideo(host), speak(host), listVoices(host), analyzeAudioTool(host));
  return t;
}

// ------------------------------------------------------------- helpers

async function approveMedia(host: MediaHost, engine: MediaEngine | undefined, title: string, detail: string): Promise<void> {
  if (host.isAutoApproved('media')) return;
  const where = engine ? `${engine.cfg.label ?? engine.cfg.id} (${engine.cfg.local ? 'local' : 'remote API — may cost money'})` : 'built-in (local)';
  const ok = await host.approve({ kind: 'media', title, detail: `Engine: ${where}\n${detail}` });
  if (!ok) throw new Error('The user rejected this media generation.');
}

async function writeOutput(host: MediaHost, rel: string, data: Buffer): Promise<string> {
  const abs = resolveInWorkspace(host, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, data);
  return path.relative(host.root!, abs).split(path.sep).join('/');
}

async function readInput(host: MediaHost, rel: string): Promise<FileInput> {
  const abs = resolveInWorkspace(host, rel);
  const data = await fs.readFile(abs);
  return { name: path.basename(abs), data, mime: mimeFor(abs) };
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'output';
}

function stamp(): string {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

function dataUri(buf: Buffer, mime: string): string {
  return `data:${mime};base64,${buf.toString('base64')}`;
}

/** Decode a base64 data URI; the MIME part may itself contain commas (codecs=vp9,opus). */
export function fromDataUri(uri: string): Buffer {
  const i = uri.indexOf(';base64,');
  return Buffer.from(i >= 0 ? uri.slice(i + 8) : uri.slice(uri.indexOf(',') + 1), 'base64');
}

/**
 * Image engine for image_prompt slides/scenes. A wrong engine name (invented, or a speech engine) is an error
 * only when real image engines exist, so the model can pick one; with none at all, callers carry on without photos.
 */
async function optionalImageEngine(host: MediaHost, id?: string): Promise<MediaEngine | undefined> {
  try {
    const e = await host.engine('image', id);
    if (e || !id) return e;
  } catch (err) {
    if (!id) throw err;
  }
  if (await host.engine('image').catch(() => undefined)) return needEngine(host, 'image', id);
  return undefined;
}

async function needEngine(host: MediaHost, cap: Capability, id?: string): Promise<MediaEngine> {
  const e = await host.engine(cap, id);
  if (!e) {
    const hint: Record<Capability, string> = {
      image: 'local: Stable Diffusion WebUI / LocalAI; API: OpenAI Images, Stability',
      tts: 'local: eSpeak NG, Kokoro, XTTS; API: OpenAI TTS, ElevenLabs',
      'voice-clone': 'local: XTTS-v2 (xtts-api-server) or any command/http engine; API: ElevenLabs',
      'image-to-3d': 'local: TripoSR / Hunyuan3D via a command or http engine, or engine "relief" (built-in 2.5D); API: Meshy, Stability Fast 3D',
      video: 'local: a command/http engine (e.g. a local text-to-video server); or use create_video for slideshow videos',
    };
    throw new Error(`No ${cap} engine${id ? ` named "${id}"` : ''} is configured. Ask the user to run "Omni Agent: Add Media Engine" (${hint[cap]}). Configured: ${host.engineSummary()}`);
  }
  return e;
}

/** Width/height of PNG, JPEG, WEBP and GIF images. */
export function imageInfo(buf: Buffer): { format: string; width: number; height: number } | undefined {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let o = 2;
    while (o + 9 < buf.length) {
      if (buf[o] !== 0xff) { o++; continue; }
      const marker = buf[o + 1];
      const len = buf.readUInt16BE(o + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { format: 'jpeg', height: buf.readUInt16BE(o + 5), width: buf.readUInt16BE(o + 7) };
      o += 2 + len;
    }
    return { format: 'jpeg', width: 0, height: 0 };
  }
  if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return { format: 'webp', width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    if (chunk === 'VP8 ') return { format: 'webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') { const b = buf.readUInt32LE(21); return { format: 'webp', width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }; }
  }
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') return { format: 'gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  return undefined;
}

async function loadVoices(host: MediaHost): Promise<VoiceProfile[]> {
  try {
    return JSON.parse(await fs.readFile(resolveInWorkspace(host, VOICES_FILE), 'utf8'));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- image

function generateImage(host: MediaHost): Tool {
  return {
    spec: {
      name: 'generate_image',
      description: `Generate an image with the configured image engine and save it to the workspace. Size comes from platform+format (e.g. platform "instagram", format "portrait") or width/height or a ratio like "16:9". Image models draw text badly — keep text out of the prompt and add it with create_carousel instead. Platforms: ${Object.keys(PLATFORMS).join(', ')}.`,
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Detailed visual description: subject, setting, style, lighting, composition, colours.' },
          negative_prompt: { type: 'string' },
          platform: { type: 'string' },
          format: { type: 'string', description: 'square | portrait | story | landscape, or "W:H", or "WxH" in pixels' },
          engine: { type: 'string', description: 'Engine id (optional)' },
          save_as: { type: 'string', description: 'Workspace path (.png). Default media/images/<prompt>.png' },
        },
        required: ['prompt'],
      },
    },
    async run(args, ctx) {
      // Small models often stop after this error; tell them the ad tools still work without photos.
      const engine = await needEngine(host, 'image', args.engine).catch((e: Error) => {
        throw new Error(`${e.message}\nYou can still finish the task: create_carousel and create_video work without an image engine (they use brand-colour backgrounds) — call them now without image_prompt.`);
      });
      const size = resolveFormat(args.platform, args.format);
      await approveMedia(host, engine, 'Generate image', `${size.width}×${size.height}\n${String(args.prompt).slice(0, 600)}`);
      const res = await engine.generateImage({ prompt: String(args.prompt), negativePrompt: args.negative_prompt, width: size.width, height: size.height }, ctx.signal);
      const info = imageInfo(res.data);
      if (!info) throw new Error(`The engine returned ${res.data.length} bytes that are not an image.`);
      const rel = await writeOutput(host, args.save_as ?? `media/images/${slug(args.prompt)}-${stamp()}.${info.format === 'jpeg' ? 'jpg' : info.format}`, res.data);
      await host.renderMedia?.({ kind: 'image', title: rel, dataUri: dataUri(res.data, `image/${info.format}`), caption: String(args.prompt) });
      const aspectOff = Math.abs(Math.log(info.width / info.height) - Math.log(size.width / size.height)) > 0.05;
      return `Saved ${rel} (${info.width}×${info.height} ${info.format.toUpperCase()}, ${Math.round(res.data.length / 1024)} KB) and showed it to the user.` +
        (aspectOff ? `\nNote: the engine produced ${info.width}×${info.height}, not the requested ${size.width}×${size.height}; create_carousel/create_video crop to fit.` : '') +
        (res.meta?.revised_prompt ? `\nEngine revised the prompt to: ${res.meta.revised_prompt}` : '');
    },
  };
}

// ---------------------------------------------------------------- voice

function cloneVoice(host: MediaHost): Tool {
  return {
    spec: {
      name: 'clone_voice',
      description: 'Create a reusable cloned voice from audio samples of ONE speaker. Only allowed with the speaker\'s explicit consent: ask the user to confirm they are the speaker or have their permission, and record that in consent_statement. Samples: clean speech, 10 s – 5 min total, WAV or MP3.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Name for the voice profile, e.g. "narrator-anna"' },
          samples: { type: 'array', items: { type: 'string' }, description: 'Workspace paths to voice recordings' },
          speaker_name: { type: 'string', description: 'Who is speaking in the samples' },
          consent_statement: { type: 'string', description: 'How consent was given, in the user\'s words (e.g. "This is my own voice" / "Anna gave written permission on 2026-12-01")' },
          consent_confirmed: { type: 'boolean', description: 'true only if the user explicitly confirmed consent in this conversation' },
          engine: { type: 'string' },
        },
        required: ['name', 'samples', 'speaker_name', 'consent_statement', 'consent_confirmed'],
      },
    },
    async run(args, ctx) {
      if (args.consent_confirmed !== true || !String(args.consent_statement ?? '').trim() || !String(args.speaker_name ?? '').trim()) {
        throw new Error('Voice cloning needs explicit consent. Ask the user to confirm that they are the speaker or have the speaker\'s permission, then call again with speaker_name, consent_statement and consent_confirmed=true.');
      }
      const samples: string[] = Array.isArray(args.samples) ? args.samples : [args.samples];
      const files = await Promise.all(samples.map((s) => readInput(host, s)));
      const reports = files.map((f) => ({ f, r: analyzeAudio(f.data) }));
      const total = reports.reduce((n, x) => n + (x.r.durationSec ?? 0), 0);
      const problems = reports.flatMap(({ f, r }) => (r.format === 'unknown' ? [`${f.name}: not WAV/MP3`] : r.issues.map((i) => `${f.name}: ${i}`)));
      if (reports.some(({ r }) => r.format === 'unknown')) throw new Error(`Unsupported sample format:\n${problems.join('\n')}`);
      if (total < 3) throw new Error(`Only ${total.toFixed(1)} s of audio — cloning needs at least 3 s (10 s+ recommended).`);

      const engine = await needEngine(host, 'voice-clone', args.engine);
      const ok = host.isAutoApproved('media') ? true : await host.approve({
        kind: 'media',
        title: `Clone voice "${args.name}" (speaker: ${args.speaker_name})`,
        detail: `Consent: ${args.consent_statement}\nSamples: ${samples.join(', ')} (${total.toFixed(1)} s)\nEngine: ${engine.cfg.label ?? engine.cfg.id} (${engine.cfg.local ? 'local' : 'remote — samples are uploaded'})\n\nOnly clone voices you own or have explicit permission to use. Do not use cloned voices to impersonate or deceive.`,
      });
      if (!ok) throw new Error('The user rejected cloning this voice.');

      const res = await engine.cloneVoice({ name: args.name, samples: files, description: `Speaker: ${args.speaker_name}` }, ctx.signal);
      const profiles = (await loadVoices(host)).filter((p) => p.name !== args.name);
      profiles.push({
        name: args.name,
        engineId: engine.cfg.id,
        voiceId: res.voiceId,
        zeroShot: res.zeroShot,
        samples,
        createdAt: new Date().toISOString(),
        consent: { speaker: args.speaker_name, statement: args.consent_statement, confirmedAt: new Date().toISOString() },
      });
      await writeOutput(host, VOICES_FILE, Buffer.from(JSON.stringify(profiles, null, 2)));
      return `Voice "${args.name}" created on ${engine.cfg.label ?? engine.cfg.id}${res.zeroShot ? ' (zero-shot: the sample is sent with each request)' : ` (voice id ${res.voiceId})`}. Consent recorded in ${VOICES_FILE}.\nSamples: ${total.toFixed(1)} s total.${problems.length ? `\nSample warnings (may reduce quality):\n- ${problems.join('\n- ')}` : ''}${total < 10 ? '\nTip: 10–60 s of clean speech gives noticeably better clones.' : ''}`;
    },
  };
}

function listVoices(host: MediaHost): Tool {
  return {
    spec: { name: 'list_voices', description: 'List cloned voice profiles (with consent records) and configured speech engines.', parameters: { type: 'object', properties: {} } },
    async run() {
      const v = await loadVoices(host);
      const lines = v.map((p) => `- ${p.name}: engine ${p.engineId}${p.zeroShot ? ' (zero-shot)' : ''}, speaker ${p.consent.speaker}, consent "${p.consent.statement}"`);
      return `${lines.length ? `Cloned voices:\n${lines.join('\n')}` : 'No cloned voices yet.'}\nEngines: ${host.engineSummary()}`;
    },
  };
}

function speak(host: MediaHost): Tool {
  return {
    spec: {
      name: 'speak',
      description: 'Turn text into speech (voiceovers, narration) with a cloned voice profile or an engine voice, save it, check its quality and play it to the user.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          voice: { type: 'string', description: 'Cloned voice profile name, or an engine voice name/id' },
          engine: { type: 'string' },
          language: { type: 'string', description: 'e.g. en, es, hi' },
          save_as: { type: 'string', description: 'Workspace path (.wav/.mp3). Default media/audio/<text>.wav' },
        },
        required: ['text'],
      },
    },
    async run(args, ctx) {
      // Models sometimes double-escape JSON ("Brew & Co"); never read escape codes aloud.
      const text = String(args.text ?? '')
        .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
        .replace(/\\n/g, ' ')
        .trim();
      if (!text) throw new Error('"text" is empty.');
      const profile = args.voice ? (await loadVoices(host)).find((p) => p.name === args.voice) : undefined;
      const engine = await needEngine(host, 'tts', args.engine ?? profile?.engineId);
      await approveMedia(host, engine, 'Generate speech', `${profile ? `Cloned voice: ${profile.name} (speaker ${profile.consent.speaker})\n` : args.voice ? `Voice: ${args.voice}\n` : ''}${text.slice(0, 600)}`);
      const samples = profile?.zeroShot ? await Promise.all(profile.samples.map((s) => readInput(host, s))) : undefined;
      const res = await engine.speak({ text, voiceId: profile ? profile.voiceId : args.voice, samples, language: args.language }, ctx.signal);
      const report = analyzeAudio(res.data);
      const rel = await writeOutput(host, args.save_as ?? `media/audio/${slug(text)}-${stamp()}.${res.ext}`, res.data);
      await host.renderMedia?.({ kind: 'audio', title: rel, dataUri: dataUri(res.data, mimeFor(rel)), caption: text.slice(0, 300) });
      const words = text.split(/\s+/).length;
      const wpm = report.durationSec ? Math.round(words / (report.durationSec / 60)) : undefined;
      const pace = wpm && (wpm < 90 || wpm > 210) ? `\nPace ${wpm} words/min is outside the natural 120–180 range — the audio may be truncated, padded or too fast.` : wpm ? `\nPace: ${wpm} words/min.` : '';
      return `Saved ${rel} and played it to the user.\n${formatAudioReport(report)}${pace}`;
    },
  };
}

function analyzeAudioTool(host: MediaHost): Tool {
  return {
    spec: { name: 'analyze_audio', description: 'Check an audio file: duration, sample rate, loudness, clipping, silence.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    async run(args) {
      const f = await readInput(host, args.path);
      return formatAudioReport(analyzeAudio(f.data));
    },
  };
}

// ------------------------------------------------------------------- 3D

function imageTo3D(host: MediaHost): Tool {
  return {
    spec: {
      name: 'image_to_3d',
      description: 'Turn a 2D image (product photo, character, object on a plain background works best) into a 3D model (.glb), check the mesh and show it in a 3D viewer. engine "relief" is the built-in offline option: a 2.5D relief/lithophane from image brightness, not a full 3D reconstruction.',
      parameters: {
        type: 'object',
        properties: {
          image: { type: 'string', description: 'Workspace path to the input image' },
          engine: { type: 'string', description: 'Engine id, or "relief" for the built-in 2.5D option' },
          prompt: { type: 'string', description: 'Optional description (some engines use it)' },
          depth: { type: 'number', description: 'relief only: height scale 0.05–0.5 (default 0.15)' },
          invert: { type: 'boolean', description: 'relief only: dark areas high instead of bright' },
          save_as: { type: 'string', description: 'Workspace path (.glb). Default media/3d/<image>.glb' },
        },
        required: ['image'],
      },
    },
    async run(args, ctx) {
      const input = await readInput(host, args.image);
      if (!imageInfo(input.data)) throw new Error(`${args.image} is not a PNG/JPEG/WEBP/GIF image.`);
      let engine: MediaEngine | undefined;
      let note = '';
      if (args.engine !== 'relief') {
        engine = await host.engine('image-to-3d', args.engine);
        if (!engine && args.engine) await needEngine(host, 'image-to-3d', args.engine);
        if (!engine) note = 'No 3D engine is configured, so the built-in relief (2.5D) builder was used. For full 3D, add an engine (Meshy, Stability Fast 3D, or a local TripoSR/Hunyuan3D command).';
      }
      await approveMedia(host, engine, 'Image → 3D model', `Input: ${args.image}${engine ? '' : ' (built-in relief builder)'}`);
      let glb: Buffer;
      if (engine) {
        glb = (await engine.imageTo3D({ image: input, prompt: args.prompt }, ctx.signal)).data;
      } else {
        if (!host.renderMedia) throw new Error('The relief builder needs the Views panel to decode the image.');
        const r = await host.renderMedia({ kind: 'heightmap', title: args.image, dataUri: dataUri(input.data, input.mime ?? 'image/png'), maxSide: 160 });
        if (!r.ok || !r.heightmap) throw new Error(`Could not decode the image: ${r.error}`);
        const tex = Buffer.from(r.heightmap.texturePng.replace(/^data:image\/png;base64,/, ''), 'base64');
        glb = buildReliefGlb(r.heightmap, tex, { depth: Math.min(0.5, Math.max(0.02, Number(args.depth) || 0.15)), invert: !!args.invert });
      }
      const report = analyzeModel(glb, 'model.glb');
      const rel = await writeOutput(host, args.save_as ?? `media/3d/${slug(path.parse(args.image).name)}-${stamp()}.glb`, glb);
      if (report.format === 'glb') await host.renderMedia?.({ kind: 'model3d', title: rel, dataUri: dataUri(glb, 'model/gltf-binary'), caption: formatModelReport(report) });
      return `Saved ${rel} (${Math.round(glb.length / 1024)} KB)${report.format === 'glb' ? ' and opened it in the 3D viewer' : ''}.\n${formatModelReport(report)}${note ? `\n${note}` : ''}`;
    },
  };
}

function inspect3D(host: MediaHost): Tool {
  return {
    spec: { name: 'inspect_3d', description: 'Check a 3D model file (.glb or .obj): meshes, vertices, triangles, materials, textures, size, and problems.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    async run(args) {
      const f = await readInput(host, args.path);
      return formatModelReport(analyzeModel(f.data, f.name));
    },
  };
}

function show3D(host: MediaHost): Tool {
  return {
    spec: { name: 'show_3d', description: 'Open a .glb model in the interactive 3D viewer (rotate/zoom, AR-ready).', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    async run(args) {
      const f = await readInput(host, args.path);
      const report = analyzeModel(f.data, f.name);
      if (report.format !== 'glb') throw new Error('The viewer shows .glb files. Convert other formats first.');
      const r = await host.renderMedia?.({ kind: 'model3d', title: args.path, dataUri: dataUri(f.data, 'model/gltf-binary'), caption: formatModelReport(report) });
      if (r && !r.ok) throw new Error(`The viewer could not load the model: ${r.error}`);
      return `Showing ${args.path}.\n${formatModelReport(report)}`;
    },
  };
}

// ------------------------------------------------------------------ ads

function checkCopy(): Tool {
  return {
    spec: {
      name: 'check_ad_copy',
      description: `Check ad copy against a platform's character limits and common policy risks (unsubstantiated claims, ALL CAPS, emoji rules, hashtags). Always run it on final copy. Platforms and fields: ${Object.entries(PLATFORMS).map(([k, p]) => `${k} (${Object.keys(p.fields).join(', ')})`).join('; ')}. Give several variants of a field as an array.`,
      parameters: {
        type: 'object',
        properties: {
          platform: { type: 'string' },
          fields: { type: 'object', description: 'e.g. {"headline": ["Variant A", "Variant B"], "description": "..."}' },
        },
        required: ['platform', 'fields'],
      },
    },
    async run(args) {
      if (!args.fields || typeof args.fields !== 'object') throw new Error('"fields" must be an object of field → text (or array of variants).');
      return checkAdCopy(String(args.platform), args.fields).summary;
    },
  };
}

interface SlideArg { headline?: string; body?: string; cta?: string; image?: string; image_prompt?: string; layout?: SlideInput['layout'] }

const text = (v: unknown): string | undefined =>
  v === undefined || v === null ? undefined : Array.isArray(v) ? v.map(String).join(' ') : String(v);

async function prepareSlides(host: MediaHost, slides: SlideArg[], size: { width: number; height: number }, engineId: string | undefined, signal?: AbortSignal): Promise<{ inputs: SlideInput[]; generated: string[]; notes: string[] }> {
  const generated: string[] = [];
  const inputs: SlideInput[] = [];
  const notes: string[] = [];
  // Without an image engine, image_prompt slides are still made (brand background, no photo).
  const wantsImages = slides.some((s) => !s.image && s.image_prompt);
  const engine = wantsImages ? await optionalImageEngine(host, engineId) : undefined;
  if (wantsImages && !engine) {
    notes.push(`No image engine${engineId ? ` named "${engineId}"` : ''} is configured, so slides with image_prompt were made without a photo (brand background). Add one with "Omni Agent: Add Media Engine" (local: Stable Diffusion WebUI; API: OpenAI Images, Stability) or pass existing image files.`);
  }
  for (let i = 0; i < slides.length; i++) {
    const s = slides[i];
    let imageDataUri: string | undefined;
    if (s.image) {
      const f = await readInput(host, s.image);
      if (!imageInfo(f.data)) throw new Error(`Slide ${i + 1}: ${s.image} is not an image.`);
      imageDataUri = dataUri(f.data, f.mime ?? 'image/png');
    } else if (s.image_prompt && engine) {
      const res = await engine.generateImage({ prompt: s.image_prompt, width: size.width, height: s.layout === 'full-bleed' ? size.height : Math.round(size.height * 0.55) }, signal);
      const info = imageInfo(res.data);
      if (!info) throw new Error(`Slide ${i + 1}: the engine did not return an image.`);
      const rel = await writeOutput(host, `media/images/${slug(s.image_prompt)}-${stamp()}-${i + 1}.${info.format === 'jpeg' ? 'jpg' : info.format}`, res.data);
      generated.push(rel);
      imageDataUri = dataUri(res.data, `image/${info.format}`);
    }
    inputs.push({ headline: text(s.headline), body: text(s.body), cta: text(s.cta), imageDataUri, layout: s.layout === 'full-bleed' && !imageDataUri ? 'text-only' : s.layout });
  }
  return { inputs, generated, notes };
}

async function brandFrom(host: MediaHost, b: any): Promise<Brand> {
  const brand: Brand = { primary: b?.primary, secondary: b?.secondary, text: b?.text, accent: b?.accent, font: b?.font, name: b?.name };
  if (b?.logo) {
    const f = await readInput(host, b.logo);
    brand.logoDataUri = f.name.toLowerCase().endsWith('.svg') ? dataUri(f.data, 'image/svg+xml') : dataUri(f.data, f.mime ?? 'image/png');
  }
  return brand;
}

const SLIDE_SCHEMA = {
  type: 'object',
  properties: {
    headline: { type: 'string', description: 'Short, punchy (≤ 8 words works best)' },
    body: { type: 'string', description: '1–2 short sentences' },
    cta: { type: 'string', description: 'Button text, e.g. "Shop now"' },
    image: { type: 'string', description: 'Workspace image path' },
    image_prompt: { type: 'string', description: 'Generate the image with the image engine (no text in the prompt)' },
    layout: { type: 'string', enum: ['image-top', 'full-bleed', 'text-only'] },
  },
};

const BRAND_SCHEMA = {
  type: 'object',
  description: 'Brand colours (#hex), font family, logo path, brand name',
  properties: { primary: { type: 'string' }, secondary: { type: 'string' }, text: { type: 'string' }, accent: { type: 'string' }, font: { type: 'string' }, logo: { type: 'string' }, name: { type: 'string' } },
};

function createCarousel(host: MediaHost): Tool {
  return {
    spec: {
      name: 'create_carousel',
      description: 'Create a carousel ad/post: each slide gets an image (existing file or generated), headline, body and CTA drawn as crisp text in brand colours, plus page dots. Saves PNG (and SVG) per slide, checks text contrast/overflow and platform slide limits, and shows the carousel to the user.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Campaign/carousel name (used for the folder)' },
          platform: { type: 'string', description: Object.keys(PLATFORMS).join(' | ') },
          format: { type: 'string', description: 'square | portrait | story | landscape | "W:H"' },
          brand: BRAND_SCHEMA,
          slides: { type: 'array', items: SLIDE_SCHEMA },
          engine: { type: 'string', description: 'Optional IMAGE engine id for image_prompt slides (omit to use the default; not a voice engine)' },
          save_dir: { type: 'string', description: 'Default media/ads/<title>' },
        },
        required: ['title', 'slides'],
      },
    },
    async run(args, ctx) {
      const slides: SlideArg[] = Array.isArray(args.slides) ? args.slides : [];
      if (!slides.length) throw new Error('"slides" must contain at least one slide.');
      const size = resolveFormat(args.platform, args.format);
      const limits = args.platform ? PLATFORMS[args.platform]?.carousel : undefined;
      const warnings: string[] = [];
      if (limits && (slides.length < limits.min || slides.length > limits.max)) warnings.push(`${PLATFORMS[args.platform].label} carousels need ${limits.min}–${limits.max} slides (got ${slides.length}).`);
      const toGenerate = slides.filter((s) => !s.image && s.image_prompt).length;
      const engine = toGenerate ? await optionalImageEngine(host, args.engine) : undefined;
      await approveMedia(host, engine, `Create carousel "${args.title}"`, `${slides.length} slides, ${size.width}×${size.height}${toGenerate ? `, ${toGenerate} images to generate` : ''}`);

      const { inputs, generated, notes: slideNotes } = await prepareSlides(host, slides, size, args.engine, ctx.signal);
      warnings.push(...slideNotes);
      const brand = await brandFrom(host, args.brand);
      const composed = inputs.map((s, i) => composeSlide(s, i, inputs.length, size, brand));
      composed.forEach((c) => warnings.push(...c.checks));

      const dir = args.save_dir ?? `media/ads/${slug(args.title)}`;
      const saved: string[] = [];
      let pngs: string[] | undefined;
      if (host.renderMedia) {
        const r = await host.renderMedia({ kind: 'carousel', title: String(args.title), slides: composed.map((c) => ({ svg: c.svg, width: c.width, height: c.height })) });
        if (!r.ok) throw new Error(`Rendering the slides failed: ${r.error}`);
        pngs = r.images;
      }
      for (let i = 0; i < composed.length; i++) {
        const n = String(i + 1).padStart(2, '0');
        saved.push(await writeOutput(host, `${dir}/slide_${n}.svg`, Buffer.from(composed[i].svg)));
        if (pngs?.[i]) saved.push(await writeOutput(host, `${dir}/slide_${n}.png`, Buffer.from(pngs[i].replace(/^data:image\/png;base64,/, ''), 'base64')));
      }
      return `Created ${composed.length} slides (${size.width}×${size.height}) in ${dir}/ and showed the carousel to the user.\nFiles: ${saved.join(', ')}${generated.length ? `\nGenerated images: ${generated.join(', ')}` : ''}\n${warnings.length ? `Checks:\n- ${warnings.join('\n- ')}` : 'Checks passed: text contrast ≥ 4.5:1, no overflow.'}`;
    },
  };
}

function createVideo(host: MediaHost): Tool {
  return {
    spec: {
      name: 'create_video',
      description: 'Create a short ad video (slideshow with animated text, gentle zoom and transitions, optional voiceover) rendered locally, saved as .webm and shown to the user. Each scene is like a carousel slide with a duration. A voiceover can be generated from text with the speech engine (voiceover_text + voice) or taken from an audio file. For AI-generated footage use an engine with the "video" capability instead.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          platform: { type: 'string' },
          format: { type: 'string', description: 'story (9:16) | square | landscape (16:9) | "W:H"' },
          brand: BRAND_SCHEMA,
          scenes: { type: 'array', items: { ...SLIDE_SCHEMA, properties: { ...SLIDE_SCHEMA.properties, duration_sec: { type: 'number', description: 'Default 3' } } } },
          voiceover_text: { type: 'string' },
          voice: { type: 'string', description: 'Cloned voice profile or engine voice for the voiceover' },
          voiceover_audio: { type: 'string', description: 'Existing audio file to use instead' },
          engine: { type: 'string', description: 'Optional IMAGE engine id for image_prompt scenes (omit to use the default). The voiceover uses the voice/TTS engine automatically — do not put it here.' },
          save_as: { type: 'string', description: 'Default media/ads/<title>/<title>.webm' },
        },
        required: ['title', 'scenes'],
      },
    },
    async run(args, ctx) {
      if (!host.renderMedia) throw new Error('Video rendering needs the Views panel.');
      const scenes: (SlideArg & { duration_sec?: number })[] = Array.isArray(args.scenes) ? args.scenes : [];
      if (!scenes.length) throw new Error('"scenes" must contain at least one scene.');
      // Video frames must have even dimensions; keep them ≤ 1080 on the short side for speed.
      const full = resolveFormat(args.platform, args.format ?? 'story');
      const k = Math.min(1, 1080 / Math.min(full.width, full.height));
      const size = { width: Math.round((full.width * k) / 2) * 2, height: Math.round((full.height * k) / 2) * 2 };
      const toGenerate = scenes.filter((s) => !s.image && s.image_prompt).length;
      const imgEngine = toGenerate ? await optionalImageEngine(host, args.engine) : undefined;
      await approveMedia(host, imgEngine, `Create video "${args.title}"`, `${scenes.length} scenes, ${size.width}×${size.height}${args.voiceover_text ? ', with voiceover' : ''}${toGenerate ? `, ${toGenerate} images to generate` : ''}`);

      const notes: string[] = [];
      let audio: Buffer | undefined;
      let audioMime = 'audio/wav';
      if (args.voiceover_audio) {
        const f = await readInput(host, args.voiceover_audio);
        audio = f.data;
        audioMime = f.mime ?? audioMime;
      } else if (args.voiceover_text) {
        const profile = args.voice ? (await loadVoices(host)).find((p) => p.name === args.voice) : undefined;
        const tts = await needEngine(host, 'tts', profile?.engineId);
        const samples = profile?.zeroShot ? await Promise.all(profile.samples.map((s) => readInput(host, s))) : undefined;
        const res = await tts.speak({ text: String(args.voiceover_text), voiceId: profile ? profile.voiceId : args.voice, samples }, ctx.signal);
        audio = res.data;
        audioMime = mimeFor(`x.${res.ext}`);
        const rel = await writeOutput(host, `media/ads/${slug(args.title)}/voiceover.${res.ext}`, res.data);
        notes.push(`Voiceover saved to ${rel}.`);
      }
      const audioReport = audio ? analyzeAudio(audio) : undefined;
      if (audioReport?.issues.length) notes.push(...audioReport.issues.map((i) => `Voiceover: ${i}`));

      const { inputs, notes: slideNotes } = await prepareSlides(host, scenes, size, args.engine, ctx.signal);
      notes.push(...slideNotes);
      const brand = await brandFrom(host, args.brand);
      let durations = scenes.map((s) => Math.max(1, Number(s.duration_sec) || 3));
      const sceneTotal = durations.reduce((a, b) => a + b, 0);
      if (audioReport?.durationSec && audioReport.durationSec > sceneTotal) {
        const f = (audioReport.durationSec + 0.5) / sceneTotal;
        durations = durations.map((d) => Math.round(d * f * 10) / 10);
        notes.push(`Scenes were stretched to fit the ${audioReport.durationSec}s voiceover.`);
      }
      const composed = inputs.map((s, i) => composeSlide(s, i, 1, size, brand));
      composed.forEach((c) => notes.push(...c.checks));

      const r = await host.renderMedia({
        kind: 'video',
        title: String(args.title),
        width: size.width,
        height: size.height,
        scenes: composed.map((c, i) => ({ svg: c.svg, durationSec: durations[i] })),
        audioDataUri: audio ? dataUri(audio, audioMime) : undefined,
      });
      if (!r.ok || !r.images?.[0]) throw new Error(`Video rendering failed: ${r.error}`);
      const webm = fromDataUri(r.images[0]);
      if (webm.length < 1000 || webm.readUInt32BE(0) !== 0x1a45dfa3) throw new Error(`The encoder produced an invalid file (${webm.length} bytes).`);
      if (audio && !['A_OPUS', 'A_VORBIS', 'A_PCM'].some((c) => webm.includes(c))) throw new Error('The video was encoded but the voiceover track is missing. The voiceover file was saved separately; try again or mux it with ffmpeg.');
      // WebM (VP9 + Opus) when the editor allows audio encoding, otherwise Matroska with PCM audio.
      const ext = r.container === 'mkv' ? '.mkv' : '.webm';
      const target = String(args.save_as ?? `media/ads/${slug(args.title)}/${slug(args.title)}${ext}`).replace(/\.(mp4|mov|webm|mkv)$/i, ext);
      if (args.save_as && /\.(mp4|mov)$/i.test(args.save_as)) notes.push(`Saved as ${ext} — convert for platforms that require MP4: ffmpeg -i in${ext} -c:v libx264 -c:a aac out.mp4`);
      if (r.container === 'mkv') notes.push('This VS Code build blocks audio compression, so the voiceover is stored as uncompressed PCM in an .mkv file (plays in VLC/most players). For upload, convert: ffmpeg -i in.mkv -c:v libx264 -c:a aac out.mp4');
      const rel = await writeOutput(host, target, webm);
      const total = durations.reduce((a, b) => a + b, 0);
      return `Rendered ${rel} (${size.width}×${size.height}, ${r.durationSec ?? total}s, ${scenes.length} scenes${audio ? ', with voiceover' : ''}, ${Math.round(webm.length / 1024)} KB) and played it to the user.${notes.length ? `\nNotes:\n- ${notes.join('\n- ')}` : ''}`;
    },
  };
}
