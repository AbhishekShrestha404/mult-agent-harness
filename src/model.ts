import type { Model, Message, Role, EventSink } from './types.ts';
import { defaultAgents } from './agents.ts';
import type { RequestGate } from './concurrency.ts';
export type RoleConfig = { timeoutMs: number; connectionTimeoutMs: number; firstTokenTimeoutMs: number; maxAttempts: number; maxOutputTokens?: number; reasoningEffort?: string; stream: boolean };
export type ModelConfig = { baseUrl: string; apiKey: string; models: Record<string, string>; fallbacks: Record<string, string[]>; timeoutMs: number; maxAttempts: number; roles?: Record<string, RoleConfig>; freeOnly?: boolean; minRequestIntervalMs?: number };
function integer(value: string | undefined, fallback: number, name: string) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value); if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${name} must be a positive integer.`); return n;
}
function effort(value: string | undefined) {
  if (!value) return undefined;
  if (!['none', 'minimal', 'low', 'medium', 'high'].includes(value)) throw new Error('Reasoning effort must be none, minimal, low, medium or high.');
  return value;
}
export function modelConfig(env: NodeJS.ProcessEnv = process.env, agentIds: string[] = defaultAgents.map(a => a.id)): ModelConfig {
  const baseUrl = env.LLM_BASE_URL?.replace(/\/+$/, ''); const apiKey = env.LLM_API_KEY;
  if (!baseUrl || !apiKey) throw new Error('Set LLM_BASE_URL and LLM_API_KEY.');
  const endpoint = new URL(`${baseUrl}/chat/completions`);
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname))) throw new Error('Use HTTPS for remote model endpoints.');
  const models = {} as Record<string, string>, fallbacks = {} as Record<string, string[]>, settings = {} as Record<string, RoleConfig>;
  for (const role of agentIds) {
    const prefix = role.toUpperCase();
    const kind = defaultAgents.find(a => a.id === role)?.kind;
    const legacyModel = kind === 'implement' ? env.DEVELOPER_MODEL : kind === 'review' ? env.REVIEWER_MODEL :
      kind === 'qa' ? env.REVIEWER_MODEL || env.DEVELOPER_MODEL : undefined;
    models[role] = env[`${prefix}_MODEL`] || legacyModel || env.LLM_MODEL || '';
    if (!models[role]) throw new Error(`Set ${prefix}_MODEL or LLM_MODEL.`);
    const legacyFallbacks = kind === 'implement' ? env.DEVELOPER_FALLBACK_MODELS :
      kind === 'review' || kind === 'qa' ? env.REVIEWER_FALLBACK_MODELS : undefined;
    fallbacks[role] = (env[`${prefix}_FALLBACK_MODELS`] ?? legacyFallbacks ?? '').split(',').map(v => v.trim()).filter(Boolean);
    const seconds = (suffix: string, global: string, fallback: number) => integer(env[`${prefix}_${suffix}`] || env[global], fallback, `${prefix}_${suffix}`) * 1000;
    settings[role] = {
      timeoutMs: seconds('TIMEOUT_SECONDS', 'LLM_TIMEOUT_SECONDS', 300),
      connectionTimeoutMs: seconds('CONNECTION_TIMEOUT_SECONDS', 'LLM_CONNECTION_TIMEOUT_SECONDS', 30),
      firstTokenTimeoutMs: seconds('FIRST_TOKEN_TIMEOUT_SECONDS', 'LLM_FIRST_TOKEN_TIMEOUT_SECONDS', 90),
      maxAttempts: integer(env[`${prefix}_MAX_RETRY_ATTEMPTS`] || env.LLM_MAX_RETRY_ATTEMPTS, 3, `${prefix}_MAX_RETRY_ATTEMPTS`),
      maxOutputTokens: env[`${prefix}_MAX_OUTPUT_TOKENS`] || env.LLM_MAX_OUTPUT_TOKENS ? integer(env[`${prefix}_MAX_OUTPUT_TOKENS`] || env.LLM_MAX_OUTPUT_TOKENS, 1, `${prefix}_MAX_OUTPUT_TOKENS`) : undefined,
      reasoningEffort: effort(env[`${prefix}_REASONING_EFFORT`] || env.LLM_REASONING_EFFORT),
      stream: (env[`${prefix}_STREAM`] || env.LLM_STREAM || 'false').toLowerCase() === 'true',
    };
  }
  const freeOnly = env.LLM_FREE_ONLY === 'true';
  if (freeOnly) {
    if (endpoint.hostname !== 'openrouter.ai') throw new Error('LLM_FREE_ONLY requires the OpenRouter endpoint.');
    for (const role of [...new Set(['planner', 'developer', 'reviewer', ...agentIds])].filter(id => agentIds.includes(id)))
      for (const model of [models[role], ...fallbacks[role]]) {
      if (!model.endsWith(':free')) throw new Error(`LLM_FREE_ONLY rejects non-free ${role} model: ${model}.`);
    }
  }
  const minRequestIntervalMs = env.LLM_MIN_REQUEST_INTERVAL_MS ? integer(env.LLM_MIN_REQUEST_INTERVAL_MS, 1, 'LLM_MIN_REQUEST_INTERVAL_MS') : 0;
  return { baseUrl, apiKey, models, fallbacks, roles: settings, timeoutMs: settings.planner.timeoutMs, maxAttempts: settings.planner.maxAttempts, freeOnly, minRequestIntervalMs };
}
function retryableStatus(status: number) { return status === 408 || status === 429 || status >= 500; }
function retryableError(error: unknown) {
  if (!(error instanceof Error)) return false;
  return ['AbortError', 'TimeoutError', 'TypeError'].includes(error.name) || ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND'].includes((error as NodeJS.ErrnoException).code || '');
}
function retryAfter(value: string | null) {
  if (!value) return 0; const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(value) - Date.now()) || 0;
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function withDeadline<T>(promise: Promise<T>, ms: number, controller: AbortController, reason: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<T>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new DOMException(reason, 'TimeoutError')); }, ms); })]).finally(() => clearTimeout(timer));
}
async function streamBody(response: Response, controller: AbortController, firstTokenMs: number) {
  if (!response.body) throw new Error('Streaming response has no body.');
  const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '', content = '', usage: Record<string, unknown> | undefined, model: string | undefined;
  let first = true;
  while (true) {
    const chunk = await (first ? withDeadline(reader.read(), firstTokenMs, controller, 'first-token timeout') : reader.read());
    if (chunk.done) break; first = false; buffer += decoder.decode(chunk.value, { stream: true });
    const parts = buffer.split(/\r?\n\r?\n/); buffer = parts.pop() || '';
    for (const part of parts) for (const line of part.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim(); if (data === '[DONE]') continue;
      const event = JSON.parse(data);
      if (event.error) throw new Error(`Provider streaming error: ${event.error.code || 'unknown'}`);
      content += event.choices?.[0]?.delta?.content || '';
      usage = event.usage || usage; model = event.model || model;
    }
  }
  return { content, usage, model };
}
export class CompatibleModel implements Model {
  private beforeAttempt: (() => number | undefined) | undefined;
  private globalBeforeAttempt: ((role: string) => number | undefined) | undefined;
  private config: ModelConfig; private emit: EventSink; private request: typeof fetch; private delay: (ms: number) => Promise<unknown>;
  private gate?: RequestGate;
  private lastRequestAt = 0;
  constructor(config: ModelConfig = modelConfig(), emit: EventSink = () => {}, request: typeof fetch = fetch, delay: (ms: number) => Promise<unknown> = sleep,
    gate?: RequestGate) {
    this.config = config; this.emit = emit; this.request = request; this.delay = delay; this.gate = gate;
  }
  setBeforeAttempt(hook: () => number | undefined) { this.beforeAttempt = hook; }
  setGlobalBeforeAttempt(hook: (role: string) => number | undefined) { this.globalBeforeAttempt = hook; }
  async complete(role: Role, messages: Message[]): Promise<string> {
    const config = this.config, settings = config.roles?.[role] || { timeoutMs: config.timeoutMs, connectionTimeoutMs: 30_000, firstTokenTimeoutMs: 90_000, maxAttempts: config.maxAttempts, stream: false };
    const candidates = [config.models[role], ...config.fallbacks[role]];
    let consecutiveTimeouts = 0;
    for (let candidate = 0; candidate < candidates.length; candidate++) {
      const model = candidates[candidate]; let optional = true;
      for (let attempt = 1; attempt <= settings.maxAttempts; attempt++) {
        const interval = this.gate ? 0 : config.minRequestIntervalMs || 0;
        const waitMs = Math.max(0, this.lastRequestAt + interval - Date.now());
        if (waitMs) { this.emit({ type: 'model_pacing', role, model, waitMs }); await this.delay(waitMs); }
        const release = this.gate ? await this.gate.acquire() : () => {};
        let remainingBudget: number | undefined;
        try { remainingBudget = Math.min(this.globalBeforeAttempt?.(role) ?? Infinity, this.beforeAttempt?.() ?? Infinity); }
        catch (error) { release(); throw error; }
        const timeoutMs = Math.min(settings.timeoutMs, remainingBudget);
        const started = Date.now(); this.lastRequestAt = started; const controller = new AbortController();
        this.emit({ type: 'model_request', role, model, attempt, timeoutMs, stream: settings.stream });
        let retryable = false, failure = '', rateDelay = 0, released = false;
        const giveBack = () => { if (!released) { released = true; release(); } };
        try {
          const payload: Record<string, unknown> = { model, messages, stream: settings.stream };
          if (optional && settings.maxOutputTokens) payload.max_tokens = settings.maxOutputTokens;
          if (optional && settings.reasoningEffort) payload.reasoning = { effort: settings.reasoningEffort };
          if (settings.stream) payload.stream_options = { include_usage: true };
          const response = await withDeadline(this.request(`${config.baseUrl}/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
            body: JSON.stringify(payload), signal: controller.signal, redirect: 'error',
          }), Math.min(settings.connectionTimeoutMs, timeoutMs), controller, 'connection timeout');
          if (!response.ok) {
            retryable = retryableStatus(response.status); failure = `HTTP ${response.status}`;
            if (response.status === 429 || response.status === 503) rateDelay = retryAfter(response.headers.get('retry-after'));
            if (rateDelay) this.gate?.defer(rateDelay);
            if (response.status === 400 && optional && (settings.maxOutputTokens || settings.reasoningEffort)) {
              const detail = await response.text();
              if (/max_tokens|reasoning|unsupported|unrecognized/i.test(detail)) {
                optional = false; attempt--; this.emit({ type: 'model_parameter_unsupported', role, model }); continue;
              }
            }
            throw new Error(`Model request failed: ${failure}.`);
          }
          const remaining = Math.max(1, timeoutMs - (Date.now() - started));
          const streamed = settings.stream && response.headers.get('content-type')?.includes('text/event-stream');
          const body = await withDeadline(streamed ? streamBody(response, controller, Math.min(settings.firstTokenTimeoutMs, remaining)) : response.json(), remaining, controller, 'overall timeout') as any;
          if (body.error) {
            const code = Number(body.error.code); retryable = retryableStatus(code);
            failure = Number.isFinite(code) ? `provider_error_${code}` : 'provider_error'; throw new Error(`Model request failed: ${failure}.`);
          }
          const result = streamed ? body.content : body.choices?.[0]?.message?.content;
          if (typeof result !== 'string' || !result.trim()) { retryable = true; failure = 'empty_response'; throw new Error('Model returned no textual response.'); }
          const usage = body.usage;
          this.emit({ type: 'model_response', role, requestedModel: model, responseModel: body.model, provider: body.provider,
            finishReason: body.choices?.[0]?.finish_reason, usage, cost: usage?.cost ?? usage?.total_cost ?? null,
            attempt, elapsedMs: Date.now() - started });
          return result;
        } catch (error) {
          giveBack();
          retryable ||= retryableError(error); failure ||= error instanceof Error ? error.message : String(error);
          const timeout = /timeout/i.test(failure) || (error instanceof Error && error.name === 'TimeoutError');
          consecutiveTimeouts = timeout ? consecutiveTimeouts + 1 : 0;
          this.emit({ type: 'model_failure', role, model, attempt, elapsedMs: Date.now() - started, retryable, error: failure });
          if (!retryable) throw error;
          if (consecutiveTimeouts >= 2) {
            if (candidate < candidates.length - 1) {
              this.emit({ type: 'model_fallback', role, fromModel: model, toModel: candidates[candidate + 1], reason: 'consecutive timeouts' }); break;
            }
            throw error;
          }
          if (attempt < settings.maxAttempts) {
            const backoffMs = Math.max(rateDelay, Math.min(30_000, 1000 * 2 ** (attempt - 1)));
            this.emit({ type: 'model_retry', role, model, attempt, nextAttempt: attempt + 1, backoffMs, reason: failure });
            if (remainingBudget !== undefined && Date.now() - started + backoffMs >= remainingBudget) throw new Error('Execution duration budget exhausted; checkpoint saved.');
            await this.delay(backoffMs);
          } else if (candidate < candidates.length - 1) this.emit({ type: 'model_fallback', role, fromModel: model, toModel: candidates[candidate + 1], reason: failure });
          else throw error;
        } finally { giveBack(); }
      }
    }
    throw new Error('Model attempts exhausted.');
  }
}
