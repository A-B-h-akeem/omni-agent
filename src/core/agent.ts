import { buildToolPrompt, parseBareToolCalls, parseToolCalls, toPromptModeMessages, ToolTagFilter } from './promptTools';
import { ToolOutcome, ToolRegistry } from './tools/registry';
import {
  ChatMessage,
  ChatResult,
  estimateTokens,
  LLMProvider,
  ProviderConfig,
  ProviderError,
  StreamEvent,
  ToolCall,
  ToolSpec,
} from './types';

export interface AgentCallbacks {
  onText?(text: string): void;
  onReasoning?(text: string): void;
  onToolCall?(call: ToolCall): void;
  onToolResult?(call: ToolCall, outcome: ToolOutcome): void;
  onNotice?(message: string): void;
}

export interface RunOptions {
  provider: LLMProvider;
  config: ProviderConfig;
  tools: ToolRegistry;
  systemPrompt: string;
  maxSteps: number;
  signal?: AbortSignal;
}

export interface RunStats {
  steps: number;
  toolCalls: number;
  toolErrors: number;
  inputTokens: number;
  outputTokens: number;
  usageEstimated: boolean;
  firstTokenMs?: number;
  totalMs: number;
  tokensPerSec?: number;
  toolMode: 'native' | 'prompt' | 'none';
  /** A reply was cut off by the model's token/context limit. */
  truncated: boolean;
  /** Empty model replies that were answered with a "continue" nudge. */
  emptyReplies?: number;
  stoppedReason: 'done' | 'max_steps' | 'aborted';
}

/**
 * The model ⇄ tools loop: send history + tools, stream the reply, run any tool
 * calls, feed results back, repeat until the model answers without tools.
 */
const MAX_EMPTY_NUDGES = 2;
export const EMPTY_REPLY_NUDGE = '(Your last reply was empty. Continue the task: call the next tool you need, or give your final answer.)';

export class Agent {
  /** Canonical history (no system message). */
  messages: ChatMessage[] = [];
  /** Providers that rejected native tools and fell back to prompt mode. */
  private promptFallback = new Set<string>();

  reset(): void {
    this.messages = [];
  }

  async run(userText: string, opts: RunOptions, cb: AgentCallbacks = {}): Promise<RunStats> {
    const started = Date.now();
    const stats: RunStats = {
      steps: 0,
      toolCalls: 0,
      toolErrors: 0,
      inputTokens: 0,
      outputTokens: 0,
      usageEstimated: false,
      totalMs: 0,
      toolMode: 'none',
      truncated: false,
      stoppedReason: 'done',
    };
    let generationMs = 0;
    let emptyNudges = 0;

    this.messages.push({ role: 'user', content: userText });

    try {
      for (let step = 1; ; step++) {
        if (opts.signal?.aborted) {
          stats.stoppedReason = 'aborted';
          break;
        }
        if (step > opts.maxSteps) {
          stats.stoppedReason = 'max_steps';
          cb.onNotice?.(`Stopped after ${opts.maxSteps} steps (setting omniAgent.maxSteps). Say "continue" to keep going.`);
          break;
        }
        stats.steps = step;

        const callStart = Date.now();
        const { result, mode, sentChars } = await this.callModel(opts, cb, () => {
          if (stats.firstTokenMs === undefined) stats.firstTokenMs = Date.now() - started;
        });
        generationMs += Date.now() - callStart;
        if (mode !== 'none') stats.toolMode = mode;

        if (result.finishReason === 'length' || result.finishReason === 'max_tokens') {
          stats.truncated = true;
          cb.onNotice?.(
            opts.config.kind === 'ollama' || opts.config.local
              ? `The reply was cut off: the model hit its context/token limit. Increase "contextWindow" for this model (currently ${opts.config.contextWindow ?? 'default'}) in omniAgent.providers, or use a model with a larger context.`
              : 'The reply was cut off because the model hit its output token limit. Increase "maxTokens" for this model in omniAgent.providers.',
          );
        }

        let calls = result.toolCalls;
        let content = result.content;
        if (!calls.length && content.includes('<tool_call>')) {
          const parsed = parseToolCalls(content);
          calls = parsed.calls;
          content = parsed.cleanText;
        }
        if (!calls.length) {
          const bare = parseBareToolCalls(content, opts.tools.specs().map((t) => t.name));
          if (bare.length) {
            calls = bare;
            content = '';
          }
        }

        if (result.usage && (result.usage.inputTokens || result.usage.outputTokens)) {
          stats.inputTokens += result.usage.inputTokens;
          stats.outputTokens += result.usage.outputTokens;
        } else {
          stats.usageEstimated = true;
          stats.inputTokens += Math.ceil(sentChars / 4);
          stats.outputTokens += estimateTokens(result.content + calls.map((c) => c.name + c.arguments).join(''));
        }

        // Small local models sometimes return a completely empty reply mid-task (measured: qwen3.5:4b after
        // profile_data, ~1 run in 5). Treating that as "done" silently drops the task, so nudge the model instead.
        if (!calls.length && !content.trim() && emptyNudges < MAX_EMPTY_NUDGES && !opts.signal?.aborted) {
          emptyNudges++;
          stats.emptyReplies = emptyNudges;
          this.messages.push({ role: 'user', content: EMPTY_REPLY_NUDGE });
          continue;
        }
        this.messages.push({ role: 'assistant', content, toolCalls: calls.length ? calls : undefined });
        if (!calls.length) break;

        for (let i = 0; i < calls.length; i++) {
          const call = calls[i];
          if (opts.signal?.aborted) {
            // Keep history valid: every tool call needs a result.
            for (const c of calls.slice(i)) {
              this.messages.push({ role: 'tool', toolCallId: c.id, name: c.name, content: 'Cancelled by the user.' });
            }
            break;
          }
          cb.onToolCall?.(call);
          const outcome = await opts.tools.execute(call.name, call.arguments, { signal: opts.signal, maxOutputChars: maxToolOutput(opts.config) });
          stats.toolCalls++;
          if (!outcome.ok) stats.toolErrors++;
          cb.onToolResult?.(call, outcome);
          this.messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: outcome.output });
        }
      }
    } catch (err) {
      if (opts.signal?.aborted || (err as Error)?.name === 'AbortError') {
        stats.stoppedReason = 'aborted';
      } else {
        throw err;
      }
    }

    stats.totalMs = Date.now() - started;
    if (generationMs > 0 && stats.outputTokens > 0) {
      stats.tokensPerSec = Math.round((stats.outputTokens / (generationMs / 1000)) * 10) / 10;
    }
    return stats;
  }

  private async callModel(
    opts: RunOptions,
    cb: AgentCallbacks,
    onFirstToken: () => void,
  ): Promise<{ result: ChatResult; mode: 'native' | 'prompt' | 'none'; sentChars: number }> {
    const specs = opts.tools.specs();
    const configured = opts.config.toolMode ?? 'auto';
    let mode: 'native' | 'prompt' | 'none' =
      specs.length === 0 ? 'none' : configured === 'prompt' || this.promptFallback.has(opts.config.id) ? 'prompt' : 'native';

    const attempt = async (m: typeof mode) => {
      const system = m === 'prompt' ? `${opts.systemPrompt}\n\n${buildToolPrompt(specs)}` : opts.systemPrompt;
      const history = trimHistory(this.messages, budgetFor(opts.config, system, m === 'native' ? specs : []));
      const messages: ChatMessage[] = [
        { role: 'system', content: system },
        ...(m === 'prompt' ? toPromptModeMessages(history) : history),
      ];
      const sentChars = messages.reduce((n, x) => n + x.content.length + JSON.stringify(x.toolCalls ?? '').length, 0);
      const filter = new ToolTagFilter();
      const onEvent = (e: StreamEvent) => {
        onFirstToken();
        if (e.type === 'text') {
          const visible = filter.push(e.text);
          if (visible) cb.onText?.(visible);
        } else cb.onReasoning?.(e.text);
      };
      const result = await opts.provider.chat(
        { messages, tools: m === 'native' ? specs : undefined, signal: opts.signal },
        onEvent,
      );
      const tail = filter.flush();
      if (tail) cb.onText?.(tail);
      return { result, mode: m, sentChars };
    };

    try {
      return await attempt(mode);
    } catch (err) {
      const canFallBack =
        mode === 'native' &&
        configured === 'auto' &&
        err instanceof ProviderError &&
        err.status !== undefined &&
        err.status >= 400 &&
        err.status < 600 &&
        /tool|function/i.test(`${err.message} ${err.body ?? ''}`);
      if (!canFallBack) throw err;
      this.promptFallback.add(opts.config.id);
      cb.onNotice?.('This model/server does not support native tool calling, so tools are now described in the prompt instead.');
      mode = 'prompt';
      return attempt(mode);
    }
  }
}

/** Keep any single tool result to ~¾ of the context window (in characters), so one big output cannot crowd out the conversation. */
export function maxToolOutput(cfg: ProviderConfig): number {
  const window = cfg.contextWindow ?? (cfg.local ? 16384 : 128000);
  return Math.max(4000, Math.min(30_000, Math.round(window * 0.75)));
}

/** Conservative token estimate for budgeting: code, CSV and JSON pack ~3 characters per token. */
const budgetTokens = (text: string) => Math.ceil(text.length / 3);

function budgetFor(cfg: ProviderConfig, system: string, specs: ToolSpec[]): number {
  const window = cfg.contextWindow ?? (cfg.local ? 32768 : 128000);
  const reserve = cfg.maxTokens ?? 4096;
  return Math.max(2000, window - reserve - budgetTokens(system) - budgetTokens(JSON.stringify(specs)));
}

function messageTokens(m: ChatMessage): number {
  return budgetTokens(m.content) + (m.toolCalls ? budgetTokens(JSON.stringify(m.toolCalls)) : 0) + 4;
}

/**
 * Keep the conversation under the model's context window: drop the oldest
 * whole turns first, then shorten old tool outputs. Never splits a tool call
 * from its result.
 */
export function trimHistory(messages: ChatMessage[], budget: number): ChatMessage[] {
  let msgs = messages.slice();
  const total = () => msgs.reduce((n, m) => n + messageTokens(m), 0);

  while (total() > budget) {
    const nextTurn = msgs.findIndex((m, i) => i > 0 && m.role === 'user');
    if (nextTurn <= 0) break;
    msgs = msgs.slice(nextTurn);
  }
  if (total() > budget) {
    msgs = msgs.map((m, i) =>
      m.role === 'tool' && i < msgs.length - 2 && m.content.length > 1500
        ? { ...m, content: m.content.slice(0, 1500) + '\n… [older output shortened to fit the context window]' }
        : m,
    );
  }
  return msgs;
}
