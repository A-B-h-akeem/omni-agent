import { AgentMode } from '../tools/workspaceTools';
import { TASKS } from './tasks';
import { BenchTask, Category, CATEGORY_LABELS, grade, TaskResult } from './types';
import { RunnerOptions, runTask } from './runner';
import { LLMProvider, ProviderConfig } from '../types';

export interface CategoryScore {
  category: Category;
  label: string;
  score: number;
  grade: string;
  tasks: number;
  skipped: number;
}

export interface Scorecard {
  modelId: string;
  modelLabel: string;
  model: string;
  local: boolean;
  date: string;
  overall: number;
  overallGrade: string;
  categories: CategoryScore[];
  /** Runs per task (scores are averages; see taskSpread for consistency). */
  repeats: number;
  /** Per task: mean score and min–max across repeats. */
  taskSpread: { id: string; mean: number; min: number; max: number }[];
  metrics: {
    tasks: number;
    completed: number;
    totalSec: number;
    avgTaskSec: number;
    avgTokensPerSec?: number;
    avgFirstTokenSec?: number;
    toolCalls: number;
    toolErrorRate: number;
    truncatedReplies: number;
    timeouts: number;
    inputTokens: number;
    outputTokens: number;
    costUsd?: number;
  };
  results: TaskResult[];
}

export async function runScorecard(
  provider: LLMProvider,
  config: ProviderConfig,
  categories: Category[] | undefined,
  opts: RunnerOptions & { tasks?: BenchTask[]; repeats?: number } = {},
): Promise<Scorecard> {
  const tasks = (opts.tasks ?? TASKS).filter((t) => !categories || categories.includes(t.category));
  const results: TaskResult[] = [];
  const repeats = Math.max(1, Math.min(10, opts.repeats ?? 1));
  for (let i = 0; i < tasks.length; i++) {
    for (let run = 1; run <= repeats; run++) {
      if (opts.signal?.aborted) break;
      opts.onProgress?.(`[${i + 1}/${tasks.length}${repeats > 1 ? ` · run ${run}/${repeats}` : ''}] ${tasks[i].title}`);
      results.push({ ...(await runTask(tasks[i], provider, config, opts)), run });
    }
  }
  return buildScorecard(config, results);
}

export function buildScorecard(config: ProviderConfig, results: TaskResult[]): Scorecard {
  const cats = [...new Set(results.map((r) => r.category))];
  const categories: CategoryScore[] = cats.map((c) => {
    const rs = results.filter((r) => r.category === c && !r.skipped);
    const score = rs.length ? Math.round((rs.reduce((n, r) => n + r.score, 0) / rs.length) * 10) / 10 : 0;
    return { category: c, label: CATEGORY_LABELS[c], score, grade: rs.length ? grade(score) : '–', tasks: rs.length, skipped: results.filter((r) => r.category === c && r.skipped).length };
  });
  const scored = categories.filter((c) => c.tasks);
  const overall = scored.length ? Math.round((scored.reduce((n, c) => n + c.score, 0) / scored.length) * 10) / 10 : 0;
  const ran = results.filter((r) => !r.skipped);
  const stats = ran.map((r) => r.stats).filter((s): s is NonNullable<typeof s> => !!s);
  const tps = stats.map((s) => s.tokensPerSec).filter((x): x is number => !!x);
  const ftt = stats.map((s) => s.firstTokenMs).filter((x): x is number => x !== undefined);
  const toolCalls = stats.reduce((n, s) => n + s.toolCalls, 0);
  const costs = ran.map((r) => r.costUsd).filter((x): x is number => x !== undefined);
  const totalSec = Math.round(ran.reduce((n, r) => n + r.durationMs, 0) / 100) / 10;
  const ids = [...new Set(ran.map((r) => r.id))];
  const taskSpread = ids.map((id) => {
    const xs = ran.filter((r) => r.id === id).map((r) => r.score);
    return { id, mean: Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10, min: Math.min(...xs), max: Math.max(...xs) };
  });
  const repeats = Math.max(1, ...results.map((r) => r.run ?? 1));
  return {
    modelId: config.id,
    modelLabel: config.label ?? config.id,
    model: config.model,
    local: !!config.local,
    date: new Date().toISOString(),
    overall,
    overallGrade: scored.length ? grade(overall) : '–',
    categories,
    repeats,
    taskSpread,
    metrics: {
      tasks: results.length,
      completed: ran.filter((r) => !r.error).length,
      totalSec,
      avgTaskSec: ran.length ? Math.round((totalSec / ran.length) * 10) / 10 : 0,
      avgTokensPerSec: tps.length ? Math.round((tps.reduce((a, b) => a + b, 0) / tps.length) * 10) / 10 : undefined,
      avgFirstTokenSec: ftt.length ? Math.round(ftt.reduce((a, b) => a + b, 0) / ftt.length / 100) / 10 : undefined,
      toolCalls,
      toolErrorRate: toolCalls ? Math.round((stats.reduce((n, s) => n + s.toolErrors, 0) / toolCalls) * 1000) / 10 : 0,
      truncatedReplies: stats.filter((s) => s.truncated).length,
      timeouts: ran.filter((r) => r.error?.startsWith('timed out')).length,
      inputTokens: stats.reduce((n, s) => n + s.inputTokens, 0),
      outputTokens: stats.reduce((n, s) => n + s.outputTokens, 0),
      costUsd: costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) * 10000) / 10000 : undefined,
    },
    results,
  };
}

export function scorecardMarkdown(cards: Scorecard[]): string {
  const lines: string[] = ['# Omni Agent — model scorecard', '', `Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`, ''];
  const cats = [...new Set(cards.flatMap((c) => c.categories.map((x) => x.category)))];
  lines.push(`| Model | Overall | ${cats.map((c) => CATEGORY_LABELS[c]).join(' | ')} | Speed (tok/s) | Tool errors | Cost |`);
  lines.push(`|---|---|${cats.map(() => '---').join('|')}|---|---|---|`);
  for (const c of cards) {
    const cell = (cat: Category) => {
      const x = c.categories.find((y) => y.category === cat);
      return x && x.tasks ? `${x.grade} (${x.score})` : '–';
    };
    lines.push(`| ${c.modelLabel}${c.local ? ' 🖥' : ' ☁'} | **${c.overallGrade} (${c.overall})** | ${cats.map(cell).join(' | ')} | ${c.metrics.avgTokensPerSec ?? '–'} | ${c.metrics.toolErrorRate}% | ${c.metrics.costUsd !== undefined ? `$${c.metrics.costUsd}` : c.local ? 'free (local)' : 'n/a'} |`);
  }
  lines.push('', 'Grades: A ≥ 90 · B ≥ 75 · C ≥ 60 · D ≥ 40 · F < 40. Each task is scored 0–100 from weighted automatic checks; a category is the average of its tasks.', '');
  for (const c of cards) {
    lines.push(`## ${c.modelLabel} (${c.model})`, '');
    lines.push(`Overall **${c.overallGrade} (${c.overall}/100)** · ${c.metrics.completed}/${c.metrics.tasks} tasks completed · ${Math.round(c.metrics.totalSec)}s total · ${c.metrics.avgTokensPerSec ?? '?'} tok/s · first token ${c.metrics.avgFirstTokenSec ?? '?'}s · ${c.metrics.toolCalls} tool calls (${c.metrics.toolErrorRate}% errors) · ${c.metrics.inputTokens} in / ${c.metrics.outputTokens} out tokens${c.metrics.truncatedReplies ? ` · ⚠ ${c.metrics.truncatedReplies} cut-off replies` : ''}${c.metrics.timeouts ? ` · ⚠ ${c.metrics.timeouts} timeouts` : ''}`, '');
    const unstable = (c.taskSpread ?? []).filter((t) => t.max - t.min >= 30);
    if (c.repeats > 1) lines.push(`Each task ran ${c.repeats}×; scores are averages.${unstable.length ? ` ⚠ Inconsistent between runs: ${unstable.map((t) => `${t.id} (${t.min}–${t.max})`).join(', ')}.` : ' Results were consistent between runs.'}`, '');
    lines.push('| Task | Score | Checks |', '|---|---|---|');
    for (const r of c.results) {
      const checks = r.skipped ? `skipped: ${r.skipped}` : r.checks.map((k) => `${k.pass === true || k.pass === 1 ? '✓' : k.pass === false || k.pass === 0 ? '✗' : '◐'} ${k.name}`).join('<br>') + (r.error ? `<br>⚠ ${r.error}` : '');
      lines.push(`| ${CATEGORY_LABELS[r.category]}: ${r.title}${r.run && c.repeats > 1 ? ` (run ${r.run})` : ''} | ${r.skipped ? '–' : r.score} | ${checks} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/** Grouped bar chart (category × model) for the Views panel. */
export function scorecardChartSpec(cards: Scorecard[]): any {
  const values = cards.flatMap((c) => c.categories.filter((x) => x.tasks).map((x) => ({ model: c.modelLabel, category: x.label, score: x.score, grade: x.grade })));
  return {
    $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
    title: 'Model scorecard by purpose (0–100)',
    data: { values },
    width: 'container',
    height: 300,
    mark: { type: 'bar', tooltip: true, cornerRadiusEnd: 2 },
    encoding: {
      x: { field: 'category', type: 'nominal', title: null, axis: { labelAngle: 0 } },
      xOffset: { field: 'model' },
      y: { field: 'score', type: 'quantitative', scale: { domain: [0, 100] }, title: 'Score' },
      color: { field: 'model', type: 'nominal', title: 'Model' },
      tooltip: [{ field: 'model' }, { field: 'category' }, { field: 'score' }, { field: 'grade' }],
    },
  };
}

/** Best model per chat mode from one or more scorecards. */
export function recommendModels(cards: Scorecard[]): Partial<Record<AgentMode, { modelId: string; label: string; score: number }>> {
  const avg = (c: Scorecard, cats: Category[]) => {
    const xs = c.categories.filter((x) => cats.includes(x.category) && x.tasks);
    return xs.length ? xs.reduce((n, x) => n + x.score, 0) / xs.length : undefined;
  };
  const map: Record<AgentMode, Category[]> = {
    code: ['coding', 'tool-use', 'safety'],
    ask: ['coding', 'tool-use'],
    data: ['data', 'tool-use'],
    viz: ['viz', 'data'],
    voice: ['safety', 'tool-use'],
    '3d': ['tool-use'],
    ads: ['ads', 'safety'],
  };
  const out: Partial<Record<AgentMode, { modelId: string; label: string; score: number }>> = {};
  for (const [mode, cats] of Object.entries(map) as [AgentMode, Category[]][]) {
    let best: { modelId: string; label: string; score: number } | undefined;
    for (const c of cards) {
      const s = avg(c, cats);
      if (s !== undefined && (!best || s > best.score)) best = { modelId: c.modelId, label: c.modelLabel, score: Math.round(s * 10) / 10 };
    }
    if (best) out[mode] = best;
  }
  return out;
}
