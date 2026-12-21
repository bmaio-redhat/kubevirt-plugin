import * as fs from 'node:fs';

import { getEnvDefaults } from './config';

export type EnmaasRole = 'planner' | 'operator' | 'critic';

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

/** Screenshot analysis for observe/critic — off with ON_QA_VISION=0. */
export function isVisionEnabled(): boolean {
  const raw = (process.env.ON_QA_VISION || process.env.ENMAAS_VISION || '1').trim();
  return !(raw === '0' || raw.toLowerCase() === 'false' || raw.toLowerCase() === 'off');
}

export function imagePartFromPngFile(filePath: string): ChatContentPart | null {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const buf = fs.readFileSync(filePath);
    if (!buf.length) return null;
    return {
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${buf.toString('base64')}` },
    };
  } catch {
    return null;
  }
}

export type ChatMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | ChatContentPart[] | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
};

function normalizeModelId(raw: string): string {
  return raw.replace(/^enmaas\//, '').trim();
}

export function resolveRoleModel(role: EnmaasRole): string {
  const env = getEnvDefaults();
  const baseModel = normalizeModelId(env.enmaasModel);
  switch (role) {
    case 'planner':
      return normalizeModelId(env.enmaasPlannerModel) || baseModel;
    case 'operator':
      return normalizeModelId(env.enmaasOperatorModel) || baseModel;
    case 'critic':
      return normalizeModelId(env.enmaasCriticModel) || baseModel;
  }
}

let cachedDiscovery: { ids: string[] } | null = null;

/**
 * Best-effort probe of EnMaaS `/v1/models` (cached per process).
 * Never fails the run if `/v1/models` is disabled or unreachable.
 */
export async function discoverEnmaasModels(): Promise<{ ids: string[] }> {
  if (cachedDiscovery) return cachedDiscovery;
  const env = getEnvDefaults();
  if (!env.enmaasBaseUrl || !env.enmaasApiKey) {
    return { ids: [] };
  }

  const base = env.enmaasBaseUrl.replace(/\/$/, '').replace(/\/v1$/, '');
  let ids: string[] = [];
  try {
    const res = await fetch(`${base}/v1/models`, {
      headers: {
        Authorization: `Bearer ${env.enmaasApiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(5_000),
    });
    if (res.ok) {
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      ids = (json.data || []).map((m) => String(m.id || '').trim()).filter(Boolean);
    }
  } catch {
    /* best effort */
  }

  cachedDiscovery = { ids };
  return cachedDiscovery;
}

/**
 * Remove `<think>...</think>` reasoning blocks (including orphan `... </think>` when
 * the endpoint chat template injects `<think>` in the assistant prompt prefix).
 */
export function stripReasoningBlocks(text: string): string {
  if (!text) return '';
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^[\s\S]*?<\/think>/i, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

/**
 * Extract and parse the first balanced JSON object from model prose,
 * tolerating `<think>` blocks and markdown code fences.
 */
export function extractJsonObject<T>(raw: string): T | null {
  const cleaned = stripReasoningBlocks(String(raw || ''))
    .replace(/```(?:json)?/gi, '')
    .trim();
  if (!cleaned) return null;

  for (let start = cleaned.indexOf('{'); start !== -1; start = cleaned.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const candidate = cleaned.slice(start, i + 1);
          try {
            return JSON.parse(candidate) as T;
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

export function messageContentToText(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text)
      .join('\n');
  }
  return '';
}

/** Drop image_url parts when the endpoint rejects multimodal payloads. */
export function stripImageParts(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    const textOnly = m.content.filter((p) => p.type === 'text');
    if (textOnly.length === 0) {
      return { ...m, content: messageContentToText(m.content) || '(image omitted)' };
    }
    return { ...m, content: textOnly.length === 1 ? textOnly[0].text : textOnly };
  });
}

/**
 * Shared EnMaaS `/v1/chat/completions` caller with retries and HTTP 400 compaction.
 */
export async function enmaasChatCompletion(options: {
  role: EnmaasRole;
  messages: ChatMessage[];
  tools?: readonly unknown[];
  toolChoice?: 'auto' | 'none';
  compactFn?: (msgs: ChatMessage[], aggressive: boolean) => ChatMessage[];
  temperature?: number;
  /** Override role model (used by operator decision race). */
  model?: string;
  signal?: AbortSignal;
}): Promise<ChatMessage> {
  const env = getEnvDefaults();
  if (!env.enmaasBaseUrl || !env.enmaasApiKey) {
    throw new Error('ENMAAS_BASE_URL and ENMAAS_API_KEY are required');
  }

  const base = env.enmaasBaseUrl.replace(/\/$/, '').replace(/\/v1$/, '');
  const endpoint = `${base}/v1/chat/completions`;
  const model = normalizeModelId(options.model || '') || resolveRoleModel(options.role);
  let payloadMessages = options.compactFn
    ? options.compactFn(options.messages, false)
    : options.messages;

  let res: Response | null = null;
  let lastErr = '';
  let downgradedOn400 = false;

  for (let attempt = 0; attempt < 4; attempt++) {
    if (options.signal?.aborted) {
      throw new DOMException('EnMaaS request aborted', 'AbortError');
    }
    const body: Record<string, unknown> = {
      model,
      messages: payloadMessages,
    };
    if (options.tools?.length) {
      body.tools = options.tools;
      body.tool_choice = options.toolChoice ?? 'auto';
    }
    if (options.temperature != null) {
      body.temperature = options.temperature;
    }

    try {
      const timeout = AbortSignal.timeout(90_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.enmaasApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (options.signal?.aborted || (err as { name?: string }).name === 'AbortError') {
        throw err;
      }
      const e = err as { message?: string; cause?: { code?: string; message?: string } };
      const cause = e.cause?.code || e.cause?.message || '';
      lastErr = [e.message || 'fetch failed', cause].filter(Boolean).join(' — ');
      res = null;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }

    if (res.ok) break;
    lastErr = await res.text().catch(() => '');
    if ([400, 413, 422].includes(res.status) && !downgradedOn400) {
      downgradedOn400 = true;
      // Vision models / endpoints may reject image_url — strip then compact.
      payloadMessages = stripImageParts(payloadMessages);
      if (options.compactFn) {
        payloadMessages = options.compactFn(payloadMessages, true);
      }
      continue;
    }
    if (![429, 502, 503].includes(res.status)) break;
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }

  if (!res?.ok) {
    const brief = lastErr
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300);
    throw new Error(
      `EnMaaS (${options.role}:${model}) failed (${
        res?.status ?? 'network'
      }) at ${endpoint}: ${brief}`,
    );
  }

  const data = (await res.json()) as {
    choices?: Array<{
      message?: ChatMessage & { reasoning_content?: string | null };
    }>;
  };
  const choice = data.choices?.[0]?.message;
  if (!choice) throw new Error(`EnMaaS (${options.role}) returned empty message`);
  if (choice.content == null) choice.content = '';
  return choice;
}

/** Optional faster peer for operator turns (`ENMAAS_OPERATOR_FAST_MODEL`). Off with `ON_QA_OPERATOR_RACE=0`. */
export function resolveOperatorFastModel(): string | null {
  const raw = (process.env.ON_QA_OPERATOR_RACE || '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off') return null;
  const fast = normalizeModelId(process.env.ENMAAS_OPERATOR_FAST_MODEL || '');
  if (!fast) return null;
  if (fast === resolveRoleModel('operator')) return null;
  return fast;
}

/**
 * Operator decision: race primary vs optional fast model; first reply with tool_calls wins.
 * Without ENMAAS_OPERATOR_FAST_MODEL this is a single completion (no extra cost).
 */
export async function enmaasOperatorDecide(options: {
  messages: ChatMessage[];
  tools?: readonly unknown[];
  toolChoice?: 'auto' | 'none';
  compactFn?: (msgs: ChatMessage[], aggressive: boolean) => ChatMessage[];
  temperature?: number;
  onEvent?: (msg: string) => void;
}): Promise<ChatMessage> {
  const { onEvent, ...chatOpts } = options;
  const fast = resolveOperatorFastModel();
  if (!fast) {
    return enmaasChatCompletion({ role: 'operator', ...chatOpts });
  }

  const primary = resolveRoleModel('operator');
  const acPrimary = new AbortController();
  const acFast = new AbortController();
  let finished = false;

  type Outcome = { model: string; msg: ChatMessage };
  const run = (model: string, ac: AbortController): Promise<Outcome> =>
    enmaasChatCompletion({
      role: 'operator',
      model,
      signal: ac.signal,
      ...chatOpts,
    }).then((msg) => ({ model, msg }));

  return new Promise<ChatMessage>((resolve, reject) => {
    let pending = 2;
    let fallback: ChatMessage | null = null;
    let lastErr: unknown = null;

    const finish = (msg: ChatMessage, winner: string) => {
      if (finished) return;
      finished = true;
      acPrimary.abort();
      acFast.abort();
      if (winner !== primary) {
        onEvent?.(`operator race: ${winner.split('/').pop()} won tool_calls`);
      }
      resolve(msg);
    };

    const onSettle = (outcome: Outcome | null, err: unknown) => {
      if (finished) return;
      if (outcome?.msg.tool_calls?.length) {
        finish(outcome.msg, outcome.model);
        return;
      }
      if (outcome?.msg) fallback = fallback || outcome.msg;
      if (err && (err as { name?: string }).name !== 'AbortError') lastErr = err;
      pending -= 1;
      if (pending > 0) return;
      if (fallback) finish(fallback, 'fallback');
      else reject(lastErr || new Error('operator race: both models failed'));
    };

    run(primary, acPrimary)
      .then((o) => onSettle(o, null))
      .catch((err) => onSettle(null, err));
    run(fast, acFast)
      .then((o) => onSettle(o, null))
      .catch((err) => onSettle(null, err));
  });
}
