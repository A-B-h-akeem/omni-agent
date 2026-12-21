import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { bench3D, benchClone, benchImage, benchTTS, engineScorecardMarkdown, Evaluators, IMAGE_PROMPTS, TTS_SENTENCES } from '../src/core/eval/engineBench';
import { encodeWav } from '../src/core/media/audio';
import { MediaEngine } from '../src/core/media/engines';
import { buildReliefGlb } from '../src/core/media/model3d';
import { encodePng } from '../src/core/media/png';

const tone = (sec: number) => encodeWav(Float32Array.from({ length: Math.round(sec * 16000) }, (_, i) => 0.4 * Math.sin(i / 6)), 16000);

async function io() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-eb-'));
  return { save: async (n: string, d: Buffer) => { const p = path.join(dir, n); await fs.writeFile(p, d); return p; } };
}

/** A fake engine; `quality` shapes the evaluator results it implies. */
function fakeEngine(id: string, opts: { msPerCall?: number; fail?: boolean } = {}) {
  return {
    cfg: { id, label: id, kind: 'command', capabilities: ['tts', 'voice-clone', 'image', 'image-to-3d'], local: true },
    speak: async (r: { text: string }) => {
      if (opts.fail) throw new Error('engine down');
      await new Promise((res) => setTimeout(res, opts.msPerCall ?? 1));
      return { data: tone(r.text.split(' ').length / 2.6), ext: 'wav' };
    },
    cloneVoice: async () => ({ voiceId: 'v1', zeroShot: false }),
    generateImage: async (r: { width: number; height: number }) => ({ data: encodePng(Math.round(r.width / 4), Math.round(r.height / 4), () => [200, 100, 50]), ext: 'png' }),
    imageTo3D: async () => ({ data: buildReliefGlb({ width: 8, height: 8, values: Array.from({ length: 64 }, (_, i) => (i % 8) / 7) }, undefined, { depth: 0.6 }), ext: 'glb' }),
  } as unknown as MediaEngine;
}

test('TTS bench: natural, intelligible, fast engine beats a robotic one; warm-up is not timed', async () => {
  let calls = 0;
  const natural: Evaluators = { audio: async (items) => items.map(() => ({ wer: 0.03, mos: 4.4 })) };
  const robotic: Evaluators = { audio: async (items) => items.map(() => ({ wer: 0.05, mos: 2.2 })) };
  const e = fakeEngine('x');
  const orig = e.speak.bind(e);
  (e as any).speak = async (r: any) => { calls++; return orig(r); };
  const good = await benchTTS(e, await io(), natural);
  const bad = await benchTTS(fakeEngine('y'), await io(), robotic);
  assert.equal(calls, TTS_SENTENCES.length + 1, 'one untimed warm-up + one call per sentence');
  assert.ok(good.score > 90 && good.grade === 'A', `good ${good.score}`);
  assert.ok(bad.score < good.score - 20, `robotic ${bad.score} should lose on naturalness`);
  assert.equal(good.metrics.mos, 4.4);
});

test('TTS bench: missing evaluator is reported, not silently scored as perfect', async () => {
  const s = await benchTTS(fakeEngine('x'), await io(), {});
  assert.ok(s.notes.some((n) => /intelligibility not measured/.test(n)));
  assert.ok(s.notes.some((n) => /naturalness not measured/.test(n)));
  const failing = await benchTTS(fakeEngine('down', { fail: true }), await io(), { audio: async () => [] });
  assert.equal(failing.metrics.failures, TTS_SENTENCES.length);
  assert.ok(failing.score < 30);
});

test('clone bench: similarity is placed between the other-voice and same-voice baselines', async () => {
  const target = { enrollment: tone(10), sameSpeaker: tone(2), otherSpeaker: tone(2), name: 't' };
  // items: [same-speaker baseline, other-speaker baseline, clone 1..3]
  const ev = (cloneSim: number): Evaluators => ({ audio: async (items) => items.map((_, i) => (i === 0 ? { similarity: 0.98 } : i === 1 ? { similarity: 0.8 } : { similarity: cloneSim, wer: 0.05, mos: 4.3 })) });
  const near = await benchClone(fakeEngine('near'), await io(), ev(0.97), target);
  const far = await benchClone(fakeEngine('far'), await io(), ev(0.82), target);
  assert.ok(Number(near.metrics.score_voice_similarity) > 90, JSON.stringify(near.metrics));
  assert.ok(Number(far.metrics.score_voice_similarity) < 15);
  assert.ok(near.score > far.score + 30);
});

test('image bench: prompt match, distinctiveness and format drive the grade', async () => {
  const good = await benchImage(fakeEngine('g'), await io(), { image: async (items) => items.map(() => ({ clip: 34, rank: 1 })) });
  const poor = await benchImage(fakeEngine('p'), await io(), { image: async (items) => items.map(() => ({ clip: 22, rank: 0 })) });
  assert.equal(good.metrics.completed, `${IMAGE_PROMPTS.length}/${IMAGE_PROMPTS.length}`);
  assert.equal(good.metrics.score_correct_format, 100);
  assert.ok(good.score > 85 && poor.score < 60, `${good.score} vs ${poor.score}`);
});

test('3D bench: shape fidelity and coherence from the mesh evaluator dominate', async () => {
  const input = [{ name: 'a.png', data: encodePng(8, 8, () => [255, 0, 0]) }];
  const faithful = await bench3D(fakeEngine('f'), await io(), input, { mesh: async (items) => items.map(() => ({ iou: 0.88, coherence: 0.99, components: 1 })) });
  const slab = await bench3D(fakeEngine('s'), await io(), input, { mesh: async (items) => items.map(() => ({ iou: 0.45, coherence: 0.4, components: 30 })) });
  assert.ok(faithful.score > slab.score + 30, `${faithful.score} vs ${slab.score}`);
  assert.equal(faithful.metrics.silhouetteIoU, 0.88);
  const md = engineScorecardMarkdown([faithful, slab]);
  assert.match(md, /## image-to-3d/);
  assert.ok(md.indexOf('| f |') < md.indexOf('| s |'), 'sorted best first');
});

test('splitWav holds out the end of a recording as a separate valid WAV', async () => {
  const { splitWav, analyzeAudio } = await import('../src/core/media/audio.js');
  const [a, b] = splitWav(tone(10), 0.75);
  assert.equal(analyzeAudio(a).durationSec, 7.5);
  assert.equal(analyzeAudio(b).durationSec, 2.5);
  assert.throws(() => splitWav(Buffer.from('ID3 not a wav'), 0.5), /must be a WAV/);
});

test('engine report rounds float noise', async () => {
  const { fmtMetric } = await import('../src/core/eval/engineBench.js');
  assert.equal(fmtMetric(0.7759999999999999), '0.776');
  assert.equal(fmtMetric(1.5719999999999998), '1.572');
  assert.equal(fmtMetric(5682), '5682');
  assert.equal(fmtMetric('6/6'), '6/6');
  assert.equal(fmtMetric(undefined), '–');
});
