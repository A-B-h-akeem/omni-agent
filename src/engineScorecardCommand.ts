import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { bench3D, benchClone, benchImage, benchTTS, EngineScore, engineScorecardMarkdown, Evaluators } from './core/eval/engineBench';
import { splitWav } from './core/media/audio';
import { engineCaps } from './core/media/engines';
import { EngineStore } from './engineStore';
import { VizPanel } from './vizPanel';

/** Runs one evaluator script (resources/eval/*.py) with the Python configured for it. */
function evaluator(ctx: vscode.ExtensionContext, python: string | undefined, script: string, log: vscode.LogOutputChannel) {
  if (!python) return undefined;
  return async (items: unknown[]) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-eval-'));
    const spec = path.join(dir, 'spec.json');
    await fs.writeFile(spec, JSON.stringify({ items }));
    const scriptPath = vscode.Uri.joinPath(ctx.extensionUri, 'resources', 'eval', script).fsPath;
    const out = await new Promise<string>((resolve, reject) =>
      execFile(python, [scriptPath, spec], { maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', HF_HUB_DISABLE_SYMLINKS_WARNING: '1' } }, (err, stdout, stderr) => {
        const line = stdout.split(/\r?\n/).find((l) => l.startsWith('OMNI_EVAL '));
        if (line) resolve(line);
        else reject(new Error(`${script} failed: ${(stderr || err?.message || '').slice(-800)}`));
      }),
    );
    log.info(`evaluator ${script}: ${out.slice(0, 300)}`);
    return JSON.parse(out.slice('OMNI_EVAL '.length));
  };
}

export async function runEngineScorecardFlow(ctx: vscode.ExtensionContext, store: EngineStore, viz: VizPanel, log: vscode.LogOutputChannel): Promise<void> {
  const all = store.list();
  if (!all.length) {
    vscode.window.showInformationMessage('Add a media engine first ("Omni Agent: Add Media Engine").');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    all.map((e) => ({ label: `${e.local ? '$(vm)' : '$(cloud)'} ${e.label ?? e.id}`, detail: engineCaps(e).join(', '), picked: true, e })),
    { canPickMany: true, title: 'Engine scorecard: which engines?' },
  );
  if (!picked?.length) return;

  const py = vscode.workspace.getConfiguration('omniAgent').get<Record<string, string>>('evaluatorPython') ?? {};
  const ev: Evaluators = {
    audio: evaluator(ctx, py.audio, 'audio_eval.py', log) as Evaluators['audio'],
    image: evaluator(ctx, py.image, 'image_eval.py', log) as Evaluators['image'],
    mesh: evaluator(ctx, py.mesh, 'mesh_eval.py', log) as Evaluators['mesh'],
  };
  const missing = (['audio', 'image', 'mesh'] as const).filter((k) => !py[k]);
  if (missing.length) {
    const go = await vscode.window.showWarningMessage(
      `Evaluators not configured: ${missing.join(', ')}. Those quality metrics (speech recognition / naturalness, prompt match, 3D shape fidelity) will be skipped and reported as "not measured".`,
      { modal: true, detail: 'Set omniAgent.evaluatorPython to a Python with the evaluator packages (see docs/LOCAL_ENGINES.md).' },
      'Run anyway',
      'Open settings',
    );
    if (go === 'Open settings') return void vscode.commands.executeCommand('workbench.action.openSettings', 'omniAgent.evaluatorPython');
    if (go !== 'Run anyway') return;
  }

  // Voice cloning is only scored on a recording of the user's own voice, with explicit consent.
  let ownVoice: Buffer | undefined;
  if (picked.some((p) => engineCaps(p.e).includes('voice-clone'))) {
    const consent = await vscode.window.showInformationMessage(
      'To score voice cloning, choose a WAV recording (15–60 s) of YOUR OWN voice.',
      { modal: true, detail: 'It is used only on this machine (and sent to any remote cloning engine you selected) to measure how closely each engine reproduces it. Only use your own voice.' },
      'Choose my recording',
      'Skip cloning',
    );
    if (consent === 'Choose my recording') {
      const uri = await vscode.window.showOpenDialog({ filters: { 'WAV audio': ['wav'] }, canSelectMany: false });
      if (uri?.[0]) ownVoice = Buffer.from(await vscode.workspace.fs.readFile(uri[0]));
    }
  }

  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-engine-scorecard-'));
  const scores: EngineScore[] = [];
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Engine scorecard', cancellable: true }, async (progress, token) => {
    const ac = new AbortController();
    token.onCancellationRequested(() => ac.abort());
    const io = (prefix: string) => ({
      save: async (n: string, d: Buffer) => {
        const p = path.join(work, `${prefix}_${n}`);
        await fs.writeFile(p, d);
        return p;
      },
      signal: ac.signal,
      onProgress: (m: string) => progress.report({ message: m }),
    });
    const run = async (label: string, fn: () => Promise<EngineScore>) => {
      if (ac.signal.aborted) return;
      try {
        scores.push(await fn());
      } catch (err) {
        log.error(`engine scorecard ${label}: ${(err as Error).message}`);
        vscode.window.showWarningMessage(`${label}: ${(err as Error).message}`);
      }
    };
    const resolve = async (id: string, cap: Parameters<EngineStore['resolve']>[0]) => (await store.resolve(cap, id))!;
    // A plain TTS engine (not a cloner) provides the "different voice" baseline for cloning.
    const plainTts = picked.find((p) => engineCaps(p.e).includes('tts') && !engineCaps(p.e).includes('voice-clone'));
    const imageEngine = picked.find((p) => engineCaps(p.e).includes('image'));

    for (const { e } of picked) {
      const caps = engineCaps(e);
      const label = e.label ?? e.id;
      if (caps.includes('tts') && !caps.includes('voice-clone')) await run(`${label} speech`, async () => benchTTS(await resolve(e.id, 'tts'), io(e.id), ev));
      if (caps.includes('voice-clone') && ownVoice) {
        await run(`${label} cloning`, async () => {
          const engine = await resolve(e.id, 'voice-clone');
          const [enrollment, sameSpeaker] = splitWav(ownVoice!, 0.75);
          const other = plainTts ? (await (await resolve(plainTts.e.id, 'tts')).speak({ text: 'Thank you for listening, and have a wonderful day.' })).data : sameSpeaker;
          const s = await benchClone(engine, io(`${e.id}_clone`), ev, { enrollment, sameSpeaker, otherSpeaker: other, name: 'your_voice' });
          if (!plainTts) s.notes.push('No plain speech engine selected, so the "different voice" baseline is missing; similarity is not calibrated.');
          return s;
        });
      }
      if (caps.includes('image')) await run(`${label} images`, async () => benchImage(await resolve(e.id, 'image'), io(e.id), ev));
      if (caps.includes('image-to-3d')) {
        await run(`${label} 3D`, async () => {
          const inputs: { name: string; data: Buffer }[] = [];
          if (imageEngine) {
            const gen = await resolve(imageEngine.e.id, 'image');
            for (const [name, prompt] of [['teapot', 'a red ceramic teapot'], ['chair', 'a modern wooden chair'], ['sneaker', 'a blue running sneaker, side view']]) {
              inputs.push({ name: `${name}.png`, data: (await gen.generateImage({ prompt: `${prompt}, product photo, isolated on a plain white background`, width: 512, height: 512 }, ac.signal)).data });
            }
          } else {
            const uris = await vscode.window.showOpenDialog({ canSelectMany: true, filters: { Images: ['png', 'jpg', 'jpeg'] }, title: 'Pick 2–5 product photos to convert to 3D' });
            for (const u of uris ?? []) inputs.push({ name: path.basename(u.fsPath), data: Buffer.from(await vscode.workspace.fs.readFile(u)) });
          }
          if (!inputs.length) throw new Error('no input images for the 3D test');
          return bench3D(await resolve(e.id, 'image-to-3d'), io(`${e.id}_3d`), inputs, ev);
        });
      }
    }
  });
  if (!scores.length) return;

  const dir = vscode.Uri.joinPath(ctx.globalStorageUri, 'engine-scorecards');
  await vscode.workspace.fs.createDirectory(dir);
  await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(dir, `engines-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), Buffer.from(JSON.stringify(scores, null, 2)));
  await viz.render({
    kind: 'vega-lite',
    title: 'Media engine scorecard',
    spec: {
      data: { values: scores.map((s) => ({ engine: s.label, capability: s.capability, score: s.score, grade: s.grade })) },
      width: 'container',
      height: 280,
      mark: { type: 'bar', tooltip: true },
      encoding: {
        x: { field: 'capability', type: 'nominal', title: null, axis: { labelAngle: 0 } },
        xOffset: { field: 'engine' },
        y: { field: 'score', type: 'quantitative', scale: { domain: [0, 100] } },
        color: { field: 'engine', type: 'nominal' },
      },
    },
  });
  const doc = await vscode.workspace.openTextDocument({ content: engineScorecardMarkdown(scores), language: 'markdown' });
  await vscode.window.showTextDocument(doc, { preview: false });
}
