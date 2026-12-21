import { analyzeAudio } from '../media/audio';
import { MediaEngine } from '../media/engines';
import { imageInfo } from '../media/mediaTools';
import { analyzeModel } from '../media/model3d';
import { grade } from './types';

/*
 * Engine scorecard: objective quality of media engines (not chat models).
 * Measurements that need ML models (speech recognition, speaker similarity,
 * CLIP) come from injected evaluators so this file stays dependency-free.
 */

export interface AudioEvalItem { audio: string; text: string; reference?: string }
export interface AudioEvalResult { transcript?: string; wer?: number; similarity?: number; /** UTMOS naturalness, 1–5 */ mos?: number }
export interface ImageEvalItem { image: string; prompt: string }
export interface ImageEvalResult { clip: number; rank: number }

export interface MeshEvalItem { model: string; image: string }
export interface MeshEvalResult { iou: number; coherence: number; components: number }

export interface Evaluators {
  audio?(items: AudioEvalItem[]): Promise<AudioEvalResult[]>;
  image?(items: ImageEvalItem[]): Promise<ImageEvalResult[]>;
  mesh?(items: MeshEvalItem[]): Promise<MeshEvalResult[]>;
}

export interface EngineScore {
  engineId: string;
  label: string;
  capability: string;
  score: number;
  grade: string;
  metrics: Record<string, number | string | undefined>;
  items: Record<string, unknown>[];
  notes: string[];
}

export interface BenchIO {
  /** Save bytes to a temp file and return its path (for evaluators). */
  save(name: string, data: Buffer): Promise<string>;
  signal?: AbortSignal;
  onProgress?(msg: string): void;
}

export const TTS_SENTENCES = [
  'Welcome to Brew and Co, where every cup is roasted fresh.',
  'Our summer sale ends on Friday, so order today and save twenty percent.',
  'Doctor Patel will see you at three thirty in room twelve.',
  'The quick brown fox jumps over the lazy dog near the riverbank.',
  'Please confirm your booking by replying yes or no.',
  'Revenue rose steadily across all four regions this quarter.',
];

export const IMAGE_PROMPTS: { prompt: string; format: [number, number] }[] = [
  { prompt: 'a red sports car on a coastal road at sunset, photograph', format: [1080, 1080] },
  { prompt: 'a bowl of fresh green salad with avocado, top view, food photography', format: [1080, 1350] },
  { prompt: 'a golden retriever puppy playing in fresh snow', format: [1200, 628] },
  { prompt: 'a minimalist living room with a green velvet sofa and plants', format: [1080, 1080] },
  { prompt: 'a cup of cappuccino with latte art on a marble table', format: [1080, 1350] },
  { prompt: 'a mountain lake reflecting snowy peaks under a blue sky', format: [1200, 628] },
];

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const r1 = (x: number) => Math.round(x * 10) / 10;

function finish(engine: MediaEngine, capability: string, parts: { name: string; weight: number; value?: number }[], metrics: EngineScore['metrics'], items: EngineScore['items'], notes: string[]): EngineScore {
  const measured = parts.filter((p) => p.value !== undefined && Number.isFinite(p.value));
  for (const p of parts) if (!measured.includes(p)) notes.push(`${p.name} not measured (evaluator unavailable)`);
  const w = measured.reduce((n, p) => n + p.weight, 0);
  const score = w ? r1((measured.reduce((n, p) => n + p.weight * p.value!, 0) / w) * 100) : 0;
  for (const p of parts) metrics[`score_${p.name}`] = p.value === undefined ? undefined : r1(p.value * 100);
  return { engineId: engine.cfg.id, label: engine.cfg.label ?? engine.cfg.id, capability, score, grade: grade(score), metrics, items, notes };
}

// ------------------------------------------------------------------- TTS

export async function benchTTS(engine: MediaEngine, io: BenchIO, ev: Evaluators, voice?: string): Promise<EngineScore> {
  const items: Record<string, unknown>[] = [];
  const evalItems: AudioEvalItem[] = [];
  const notes: string[] = [];
  let failures = 0;
  // Untimed warm-up: the first request often includes loading the model.
  await engine.speak({ text: 'Warm up.', voiceId: voice }, io.signal).catch(() => {});
  for (let i = 0; i < TTS_SENTENCES.length; i++) {
    const text = TTS_SENTENCES[i];
    io.onProgress?.(`${engine.cfg.label ?? engine.cfg.id}: sentence ${i + 1}/${TTS_SENTENCES.length}`);
    const t0 = Date.now();
    try {
      const res = await engine.speak({ text, voiceId: voice }, io.signal);
      const ms = Date.now() - t0;
      const a = analyzeAudio(res.data);
      const path = await io.save(`tts_${i}.${res.ext}`, res.data);
      const wpm = a.durationSec ? (text.split(/\s+/).length / a.durationSec) * 60 : 0;
      items.push({ text, ms, durationSec: a.durationSec, rtf: a.durationSec ? r1((ms / 1000 / a.durationSec) * 100) / 100 : undefined, wpm: Math.round(wpm), issues: a.issues, path });
      evalItems.push({ audio: path, text });
    } catch (err) {
      failures++;
      items.push({ text, error: (err as Error).message });
    }
  }
  const ok = items.filter((x) => !x.error);
  const evals = ev.audio && evalItems.length ? await ev.audio(evalItems) : undefined;
  evals?.forEach((e, i) => Object.assign(ok[i], { transcript: e.transcript, wer: e.wer, mos: e.mos }));
  const wer = evals ? mean(evals.map((e) => e.wer ?? 1)) : undefined;
  const mosVals = (evals ?? []).map((e) => e.mos).filter((x): x is number => typeof x === 'number');
  const mos = mosVals.length ? mean(mosVals) : undefined;
  const rtf = mean(ok.map((x) => Number(x.rtf)).filter(Number.isFinite));
  const paceOk = ok.filter((x) => Number(x.wpm) >= 110 && Number(x.wpm) <= 200).length;
  if (failures) notes.push(`${failures} of ${TTS_SENTENCES.length} requests failed`);
  return finish(
    engine,
    'tts',
    [
      { name: 'intelligibility', weight: 40, value: wer === undefined ? undefined : clamp01(1 - wer / 0.5) * (ok.length / TTS_SENTENCES.length) },
      // UTMOS ~2.0 = robotic/poor, ~4.3+ = close to natural human speech.
      { name: 'naturalness', weight: 30, value: mos === undefined ? undefined : clamp01((mos - 2) / 2.3) * (ok.length / TTS_SENTENCES.length) },
      { name: 'audio_quality', weight: 10, value: ok.length ? ok.filter((x) => !(x.issues as string[]).length).length / TTS_SENTENCES.length : 0 },
      { name: 'natural_pace', weight: 5, value: paceOk / TTS_SENTENCES.length },
      { name: 'speed', weight: 15, value: Number.isFinite(rtf) ? clamp01((3 - rtf) / 2.5) : 0 },
    ],
    { wer: wer === undefined ? undefined : r1(wer * 1000) / 1000, mos: mos === undefined ? undefined : r1(mos * 100) / 100, realTimeFactor: Number.isFinite(rtf) ? r1(rtf * 100) / 100 : undefined, avgLatencyMs: Math.round(mean(ok.map((x) => Number(x.ms)))), failures },
    items,
    notes,
  );
}

// --------------------------------------------------------- voice cloning

/**
 * Cloning accuracy without using any real person's voice: the target is a
 * synthetic reference speaker. Similarity is placed on a scale calibrated per
 * test — 0 = as similar as a *different* voice, 1 = as similar as the target
 * voice itself saying new words.
 */
export async function benchClone(
  engine: MediaEngine,
  io: BenchIO,
  ev: Evaluators,
  target: { enrollment: Buffer; sameSpeaker: Buffer; otherSpeaker: Buffer; name: string },
): Promise<EngineScore> {
  const notes: string[] = [];
  const enrollPath = await io.save(`clone_${target.name}_enroll.wav`, target.enrollment);
  const samePath = await io.save(`clone_${target.name}_same.wav`, target.sameSpeaker);
  const otherPath = await io.save(`clone_${target.name}_other.wav`, target.otherSpeaker);
  io.onProgress?.(`${engine.cfg.label ?? engine.cfg.id}: cloning ${target.name}`);
  const t0 = Date.now();
  const cloned = await engine.cloneVoice({ name: `bench_${target.name}`, samples: [{ name: `${target.name}.wav`, data: target.enrollment, mime: 'audio/wav' }] }, io.signal);
  const cloneMs = Date.now() - t0;
  const sentences = TTS_SENTENCES.slice(0, 3);
  const items: Record<string, unknown>[] = [];
  const evalItems: AudioEvalItem[] = [
    { audio: samePath, text: '', reference: enrollPath },
    { audio: otherPath, text: '', reference: enrollPath },
  ];
  for (let i = 0; i < sentences.length; i++) {
    io.onProgress?.(`${engine.cfg.label ?? engine.cfg.id}: cloned sentence ${i + 1}/${sentences.length}`);
    const t1 = Date.now();
    const res = await engine.speak({ text: sentences[i], voiceId: cloned.voiceId, samples: cloned.zeroShot ? [{ name: 'ref.wav', data: target.enrollment }] : undefined }, io.signal);
    const a = analyzeAudio(res.data);
    const path = await io.save(`clone_${target.name}_${i}.${res.ext}`, res.data);
    items.push({ text: sentences[i], ms: Date.now() - t1, durationSec: a.durationSec, issues: a.issues, path });
    evalItems.push({ audio: path, text: sentences[i], reference: enrollPath });
  }
  const evals = ev.audio ? await ev.audio(evalItems) : undefined;
  let simScore: number | undefined;
  let wer: number | undefined;
  let mos: number | undefined;
  const metrics: EngineScore['metrics'] = { cloneMs };
  if (evals) {
    const upper = evals[0].similarity ?? NaN;
    const lower = evals[1].similarity ?? NaN;
    const clones = evals.slice(2);
    clones.forEach((e, i) => Object.assign(items[i], { similarity: e.similarity, wer: e.wer, transcript: e.transcript, mos: e.mos }));
    const m = clones.map((e) => e.mos).filter((x): x is number => typeof x === 'number');
    if (m.length) mos = mean(m);
    const sim = mean(clones.map((e) => e.similarity ?? 0));
    wer = mean(clones.map((e) => e.wer ?? 1));
    simScore = upper > lower ? clamp01((sim - lower) / (upper - lower)) : undefined;
    Object.assign(metrics, { similarity: r1(sim * 1000) / 1000, sameVoiceBaseline: upper, otherVoiceBaseline: lower, wer: r1(wer * 1000) / 1000, mos: mos === undefined ? undefined : r1(mos * 100) / 100 });
    if (upper <= lower) notes.push('Similarity baselines are not separable for this target; similarity not scored.');
  }
  return finish(
    engine,
    'voice-clone',
    [
      { name: 'voice_similarity', weight: 45, value: simScore },
      { name: 'intelligibility', weight: 25, value: wer === undefined ? undefined : clamp01(1 - wer / 0.5) },
      { name: 'naturalness', weight: 20, value: mos === undefined ? undefined : clamp01((mos - 2) / 2.3) },
      { name: 'audio_quality', weight: 10, value: items.filter((x) => !(x.issues as string[]).length).length / sentences.length },
    ],
    metrics,
    items,
    notes,
  );
}

// ----------------------------------------------------------------- image

export async function benchImage(engine: MediaEngine, io: BenchIO, ev: Evaluators, prompts = IMAGE_PROMPTS): Promise<EngineScore> {
  const items: Record<string, unknown>[] = [];
  const evalItems: ImageEvalItem[] = [];
  const notes: string[] = [];
  await engine.generateImage({ prompt: 'warm up', width: 512, height: 512 }, io.signal).catch(() => {}); // untimed warm-up
  for (let i = 0; i < prompts.length; i++) {
    const { prompt, format } = prompts[i];
    io.onProgress?.(`${engine.cfg.label ?? engine.cfg.id}: image ${i + 1}/${prompts.length}`);
    const t0 = Date.now();
    try {
      const res = await engine.generateImage({ prompt, width: format[0], height: format[1] }, io.signal);
      const ms = Date.now() - t0;
      const info = imageInfo(res.data);
      if (!info) throw new Error('not an image');
      const path = await io.save(`image_${i}.${info.format === 'jpeg' ? 'jpg' : info.format}`, res.data);
      const aspectErr = Math.abs(Math.log(info.width / info.height) - Math.log(format[0] / format[1]));
      items.push({ prompt, ms, width: info.width, height: info.height, aspectOk: aspectErr < 0.08, path });
      evalItems.push({ image: path, prompt });
    } catch (err) {
      items.push({ prompt, error: (err as Error).message });
    }
  }
  const ok = items.filter((x) => !x.error);
  const evals = ev.image && evalItems.length ? await ev.image(evalItems) : undefined;
  evals?.forEach((e, i) => Object.assign(ok[i], { clip: e.clip, rank: e.rank }));
  const clip = evals ? mean(evals.map((e) => e.clip)) : undefined;
  const rank = evals ? mean(evals.map((e) => e.rank)) : undefined;
  const ms = mean(ok.map((x) => Number(x.ms)));
  if (ok.length < prompts.length) notes.push(`${prompts.length - ok.length} of ${prompts.length} images failed`);
  const completion = ok.length / prompts.length;
  return finish(
    engine,
    'image',
    [
      // CLIP ViT-B/32: ~20 = unrelated, ~35 = excellent agreement.
      { name: 'prompt_match', weight: 45, value: clip === undefined ? undefined : clamp01((clip - 20) / 15) * completion },
      { name: 'distinctiveness', weight: 20, value: rank === undefined ? undefined : rank * completion },
      { name: 'correct_format', weight: 15, value: ok.filter((x) => x.aspectOk).length / prompts.length },
      { name: 'speed', weight: 20, value: Number.isFinite(ms) ? clamp01((30_000 - ms) / 28_000) : 0 },
    ],
    { clipScore: clip === undefined ? undefined : r1(clip), avgMsPerImage: Math.round(ms), completed: `${ok.length}/${prompts.length}` },
    items,
    notes,
  );
}

// -------------------------------------------------------------------- 3D

export async function bench3D(engine: MediaEngine, io: BenchIO, inputs: { name: string; data: Buffer }[], ev: Evaluators = {}): Promise<EngineScore> {
  const items: Record<string, unknown>[] = [];
  const notes: string[] = [];
  const meshItems: MeshEvalItem[] = [];
  for (let i = 0; i < inputs.length; i++) {
    io.onProgress?.(`${engine.cfg.label ?? engine.cfg.id}: model ${i + 1}/${inputs.length}`);
    const t0 = Date.now();
    try {
      const res = await engine.imageTo3D({ image: { name: inputs[i].name, data: inputs[i].data, mime: 'image/png' } }, io.signal);
      const ms = Date.now() - t0;
      const rep = analyzeModel(res.data, `x.${res.ext}`);
      const path = await io.save(`model_${i}.${res.ext}`, res.data);
      const size = rep.bounds?.size ?? [0, 0, 0];
      const depthRatio = Math.min(...size) / Math.max(...size, 1e-9);
      const inputPath = await io.save(`input_${i}_${inputs[i].name}`, inputs[i].data);
      items.push({ input: inputs[i].name, ms, format: rep.format, triangles: rep.triangles, textures: rep.textures, depthRatio: r1(depthRatio * 100) / 100, issues: rep.issues, path });
      if (rep.format === 'glb') meshItems.push({ model: path, image: inputPath });
    } catch (err) {
      items.push({ input: inputs[i].name, error: (err as Error).message });
    }
  }
  const ok = items.filter((x) => !x.error);
  const n = inputs.length;
  const ms = mean(ok.map((x) => Number(x.ms)));
  if (ok.length < n) notes.push(`${n - ok.length} of ${n} conversions failed`);
  // Shape fidelity: does the mesh actually look like the object in the input image?
  const shapes = ev.mesh && meshItems.length ? await ev.mesh(meshItems) : undefined;
  shapes?.forEach((r, i) => Object.assign(items.find((x) => x.path === meshItems[i].model)!, r));
  const iou = shapes ? mean(shapes.map((r) => r.iou)) : undefined;
  const coherence = shapes ? mean(shapes.map((r) => r.coherence)) : undefined;
  return finish(
    engine,
    'image-to-3d',
    [
      // Silhouette IoU: ~0.4 = barely resembles the object, ~0.85+ = faithful shape.
      { name: 'shape_fidelity', weight: 35, value: iou === undefined ? undefined : clamp01((iou - 0.4) / 0.45) * (ok.length / n) },
      { name: 'coherence', weight: 15, value: coherence === undefined ? undefined : clamp01((coherence - 0.5) / 0.45) * (ok.length / n) },
      { name: 'valid_mesh', weight: 15, value: ok.filter((x) => x.format === 'glb' && !(x.issues as string[]).length).length / n },
      // A real 3D object has volume; a relief/flat card has depth ≪ width.
      { name: 'true_3d', weight: 15, value: ok.length ? mean(ok.map((x) => clamp01(Number(x.depthRatio) / 0.35))) * (ok.length / n) : 0 },
      { name: 'detail', weight: 5, value: ok.length ? mean(ok.map((x) => clamp01(Math.log10(Math.max(1, Number(x.triangles))) / 5))) : 0 },
      { name: 'speed', weight: 15, value: Number.isFinite(ms) ? clamp01((120_000 - ms) / 110_000) : 0 },
    ],
    { avgMs: Math.round(ms), completed: `${ok.length}/${n}`, avgTriangles: Math.round(mean(ok.map((x) => Number(x.triangles)))), silhouetteIoU: iou === undefined ? undefined : r1(iou * 100) / 100, coherence: coherence === undefined ? undefined : r1(coherence * 100) / 100 },
    items,
    notes,
  );
}

/** Round float noise (0.7759999999999999 → 0.776) for reports. */
export function fmtMetric(v: unknown): string {
  if (v === undefined || v === null) return '–';
  return typeof v === 'number' && !Number.isInteger(v) ? String(+v.toPrecision(4)) : String(v);
}

export function engineScorecardMarkdown(scores: EngineScore[]): string {
  const lines = ['# Omni Agent — media engine scorecard', '', `Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`, ''];
  const caps = [...new Set(scores.map((s) => s.capability))];
  for (const cap of caps) {
    const rows = scores.filter((s) => s.capability === cap).sort((a, b) => b.score - a.score);
    const metricKeys = [...new Set(rows.flatMap((r) => Object.keys(r.metrics)))];
    lines.push(`## ${cap}`, '', `| Engine | Grade | ${metricKeys.join(' | ')} |`, `|---|---|${metricKeys.map(() => '---').join('|')}|`);
    for (const r of rows) lines.push(`| ${r.label} | **${r.grade} (${r.score})** | ${metricKeys.map((k) => fmtMetric(r.metrics[k])).join(' | ')} |`);
    for (const r of rows) if (r.notes.length) lines.push('', `Notes for ${r.label}: ${r.notes.join('; ')}`);
    lines.push('');
  }
  return lines.join('\n');
}
