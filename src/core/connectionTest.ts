import { estimateTokens, LLMProvider, ToolMode } from './types';

export interface ConnectionReport {
  reachable: boolean;
  basicOk: boolean;
  reply?: string;
  firstTokenMs?: number;
  totalMs?: number;
  tokensPerSec?: number;
  nativeToolCalls?: boolean;
  toolCallDetail?: string;
  recommendedToolMode?: ToolMode;
  /** Local servers that report it (Ollama): share of the model in GPU memory. */
  gpuPercent?: number;
  modelSizeGB?: number;
  error?: string;
}

/**
 * Smoke test for a configured model:
 *  1. Can we reach it and does it follow a trivial instruction? (latency, speed)
 *  2. Does it support native function calling? (decides tool mode)
 */
export async function testConnection(provider: LLMProvider, signal?: AbortSignal): Promise<ConnectionReport> {
  const report: ConnectionReport = { reachable: false, basicOk: false };

  // 1. Basic reply
  const t0 = Date.now();
  let firstAt: number | undefined;
  try {
    const r = await provider.chat(
      {
        messages: [
          { role: 'system', content: 'You are a connectivity test. Follow the instruction exactly.' },
          { role: 'user', content: 'Reply with only the word OK.' },
        ],
        maxTokens: 400,
        temperature: 0,
        signal,
      },
      () => {
        firstAt ??= Date.now();
      },
    );
    const t1 = Date.now();
    report.reachable = true;
    report.reply = r.content.trim().slice(0, 200);
    report.basicOk = /\bok\b/i.test(r.content);
    report.firstTokenMs = (firstAt ?? t1) - t0;
    report.totalMs = t1 - t0;
    const outTokens = r.usage?.outputTokens || estimateTokens(r.content);
    const genMs = t1 - (firstAt ?? t0);
    if (genMs > 0 && outTokens > 1) report.tokensPerSec = Math.round((outTokens / (genMs / 1000)) * 10) / 10;
  } catch (err) {
    report.error = (err as Error)?.message ?? String(err);
    return report;
  }

  // 2. Native tool calling
  try {
    const r = await provider.chat({
      messages: [
        { role: 'system', content: 'You are a helpful assistant. Use the provided tools when they are relevant.' },
        { role: 'user', content: 'What is the current time in Paris? Use the get_time tool.' },
      ],
      tools: [
        {
          name: 'get_time',
          description: 'Get the current local time in a city.',
          parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
        },
      ],
      maxTokens: 800,
      temperature: 0,
      signal,
    });
    const call = r.toolCalls.find((c) => c.name === 'get_time');
    let argsOk = false;
    try {
      argsOk = /paris/i.test(JSON.parse(call?.arguments ?? '{}').city ?? '');
    } catch {
      /* invalid JSON */
    }
    report.nativeToolCalls = !!call && argsOk;
    report.toolCallDetail = call ? `called get_time(${call.arguments})` : 'model answered without calling the tool';
  } catch (err) {
    report.nativeToolCalls = false;
    report.toolCallDetail = `server rejected tools: ${((err as Error)?.message ?? '').slice(0, 200)}`;
  }
  report.recommendedToolMode = report.nativeToolCalls ? 'native' : 'prompt';
  const withLoad = provider as LLMProvider & { loadInfo?(s?: AbortSignal): Promise<{ sizeBytes: number; gpuPercent: number } | undefined> };
  if (withLoad.loadInfo) {
    const info = await withLoad.loadInfo(signal).catch(() => undefined);
    if (info) {
      report.gpuPercent = info.gpuPercent;
      report.modelSizeGB = Math.round((info.sizeBytes / 1e9) * 10) / 10;
    }
  }
  return report;
}
