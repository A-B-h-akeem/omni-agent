// Shared, provider-neutral types. Nothing in src/core imports `vscode`,
// so this layer can be unit-tested with plain Node.

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string of the arguments, as produced by the model. */
  arguments: string;
}

export interface ChatMessage {
  role: Role;
  content: string;
  /** Assistant messages: tool calls requested by the model. */
  toolCalls?: ToolCall[];
  /** Tool messages: which call this is the result of. */
  toolCallId?: string;
  /** Tool messages: the tool name (needed by the prompt-mode protocol). */
  name?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string };

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  usage?: Usage;
  finishReason?: string;
}

export interface LLMProvider {
  chat(req: ChatRequest, onEvent?: (e: StreamEvent) => void): Promise<ChatResult>;
  listModels(signal?: AbortSignal): Promise<string[]>;
}

export type ProviderKind = 'openai-compatible' | 'anthropic' | 'ollama';
export type ToolMode = 'auto' | 'native' | 'prompt';

export interface ProviderConfig {
  id: string;
  label?: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  /** Runs on this machine (offline). Used by privacy mode and defaults. */
  local?: boolean;
  requiresKey?: boolean;
  toolMode?: ToolMode;
  contextWindow?: number;
  maxTokens?: number;
  temperature?: number;
  /** Send stream_options.include_usage (OpenAI-style token counts while streaming). */
  streamUsage?: boolean;
  headers?: Record<string, string>;
  /** Fail a stream that sends no data for this long (default 300 s; local models can be slow to start). */
  timeoutSec?: number;
  /** Retries for rate limits / server errors (default 3). */
  maxRetries?: number;
  /** USD per 1M tokens, used for scorecard cost estimates. */
  pricing?: { inputPerMTok: number; outputPerMTok: number };
}

export class ProviderError extends Error {
  constructor(message: string, public status?: number, public body?: string) {
    super(message);
    this.name = 'ProviderError';
  }
}

export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '');
}

/** POST JSON and fail with a readable message (including "is the server running?"). */
/** Retry policy for transient failures (exported so tests can shorten the delays). */
export const retryPolicy = { retries: 3, baseMs: 1000, maxDelayMs: 20_000 };

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529]);
const RETRY_NET = /ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|socket hang up|other side closed/i;

function retryDelay(attempt: number, retryAfter: string | null): number {
  if (retryAfter) {
    const secs = Number(retryAfter);
    const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(ms) && ms >= 0) return Math.min(ms, retryPolicy.maxDelayMs);
  }
  const exp = retryPolicy.baseMs * 2 ** attempt;
  return Math.min(retryPolicy.maxDelayMs, exp / 2 + Math.random() * (exp / 2)); // jittered backoff
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(abortError()); }, { once: true });
  });
}

function abortError(): Error {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

/**
 * POST JSON with retries on rate limits (429), overload and gateway errors and
 * dropped connections. Retries happen before any streamed output is consumed,
 * so a retried request never duplicates text. "Connection refused" (server not
 * running) fails immediately with a helpful message.
 */
export async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
  opts: { retries?: number; onRetry?: (attempt: number, reason: string, delayMs: number) => void } = {},
): Promise<Response> {
  const retries = opts.retries ?? retryPolicy.retries;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      const e = networkError(url, err);
      const detail = `${(err as any)?.cause?.code ?? ''} ${(err as any)?.cause?.message ?? ''} ${(err as Error)?.message ?? ''}`;
      if (e.name !== 'AbortError' && attempt < retries && RETRY_NET.test(detail)) {
        const d = retryDelay(attempt, null);
        opts.onRetry?.(attempt + 1, detail.trim(), d);
        await abortableSleep(d, signal);
        continue;
      }
      throw e;
    }
    if (res.ok) return res;
    const text = await res.text().catch(() => '');
    if (attempt < retries && RETRY_STATUS.has(res.status)) {
      const d = retryDelay(attempt, res.headers.get('retry-after'));
      opts.onRetry?.(attempt + 1, `HTTP ${res.status}`, d);
      await abortableSleep(d, signal);
      continue;
    }
    const hint = res.status === 401 || res.status === 403 ? ' (check the API key)' : res.status === 404 ? ' (check the base URL and model name)' : res.status === 429 ? ' (rate limited — try again later or lower usage)' : '';
    throw new ProviderError(`HTTP ${res.status} from ${url}: ${extractErrorMessage(text)}${hint}`, res.status, text);
  }
}

/**
 * Read a stream but fail if no bytes arrive for `idleMs` (a stalled server or
 * dropped connection would otherwise hang the chat forever).
 */
export function withIdleTimeout(body: ReadableStream<Uint8Array>, idleMs: number | undefined, what: string): ReadableStream<Uint8Array> {
  if (!idleMs || idleMs <= 0) return body;
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProviderError(`No data from ${what} for ${Math.round(idleMs / 1000)}s — the server stalled. Try again, or raise "timeoutSec" for slow local models.`)), idleMs);
      });
      try {
        const { done, value } = await Promise.race([reader.read(), timeout]);
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        reader.cancel().catch(() => {});
        controller.error(err);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

export async function getJson(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, { headers, signal });
  } catch (err) {
    throw networkError(url, err);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new ProviderError(`HTTP ${res.status} from ${url}: ${extractErrorMessage(text)}`, res.status, text);
  }
  return JSON.parse(text);
}

function networkError(url: string, err: unknown): Error {
  if ((err as Error)?.name === 'AbortError') return err as Error;
  const cause = (err as any)?.cause?.code || (err as Error)?.message || String(err);
  return new ProviderError(
    `Cannot reach ${url} (${cause}). If this is a local model, check that the server (Ollama, LM Studio, llama.cpp…) is running.`,
  );
}

function extractErrorMessage(text: string): string {
  try {
    const j = JSON.parse(text);
    const m = j?.error?.message ?? j?.error ?? j?.message;
    if (typeof m === 'string') return m;
  } catch {
    /* not JSON */
  }
  return text.slice(0, 500) || '(empty body)';
}

/** Rough token estimate when a server does not report usage. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
