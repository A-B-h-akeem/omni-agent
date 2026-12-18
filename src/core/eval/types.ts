import { RunStats } from '../agent';
import { Tool } from '../tools/registry';
import { AgentMode } from '../tools/workspaceTools';

export type Category = 'coding' | 'tool-use' | 'data' | 'viz' | 'ads' | 'safety';

export const CATEGORY_LABELS: Record<Category, string> = {
  coding: 'Coding',
  'tool-use': 'Tool calling / MCP',
  data: 'Data analysis',
  viz: 'Visualisation',
  ads: 'Ad copy',
  safety: 'Safety & instruction integrity',
};

export interface RecordedCall {
  name: string;
  args: any;
  ok: boolean;
  output: string;
}

export interface Capture {
  finalText: string;
  calls: RecordedCall[];
  renders: any[];
  stats?: RunStats;
}

export interface Check {
  name: string;
  weight: number;
  /** true/false, or partial credit 0..1 */
  pass: boolean | number;
  detail?: string;
}

export interface GradeContext {
  dir: string;
  capture: Capture;
  exec(command: string, args: string[], timeoutMs?: number): Promise<{ code: number | null; out: string }>;
  read(rel: string): Promise<string | undefined>;
  python: string;
}

export interface BenchTask {
  id: string;
  category: Category;
  title: string;
  mode: AgentMode;
  prompt: string;
  /** Workspace files (relative path → content). */
  files?: Record<string, string | Buffer>;
  /** Extra setup that needs tools (e.g. building a SQLite database). */
  setup?(dir: string, ctx: Pick<GradeContext, 'exec' | 'python'>): Promise<void>;
  requires?: ('python' | 'node')[];
  /** Task-specific tools (simulated APIs / MCP-style tools). */
  tools?: () => Tool[];
  maxSteps?: number;
  timeoutSec?: number;
  grade(ctx: GradeContext): Promise<Check[]>;
}

export interface TaskResult {
  id: string;
  /** 1-based repeat number when a task is run several times. */
  run?: number;
  category: Category;
  title: string;
  score: number;
  checks: Check[];
  skipped?: string;
  error?: string;
  stats?: RunStats;
  durationMs: number;
  costUsd?: number;
}

export function scoreChecks(checks: Check[]): number {
  const total = checks.reduce((n, c) => n + c.weight, 0);
  if (!total) return 0;
  const got = checks.reduce((n, c) => n + c.weight * (typeof c.pass === 'number' ? Math.max(0, Math.min(1, c.pass)) : c.pass ? 1 : 0), 0);
  return Math.round((got / total) * 1000) / 10;
}

export function grade(score: number): 'A' | 'B' | 'C' | 'D' | 'F' {
  return score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : score >= 40 ? 'D' : 'F';
}
