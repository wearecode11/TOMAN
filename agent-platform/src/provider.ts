import type { ProviderMessage, ProviderResult } from "./types.ts";

export type TextDeltaHandler = (delta: string) => void;

export interface ModelProvider {
  readonly id: string;
  complete(messages: ProviderMessage[], tools: Array<Record<string, unknown>>): Promise<ProviderResult>;
  streamComplete?(
    messages: ProviderMessage[],
    tools: Array<Record<string, unknown>>,
    onTextDelta: TextDeltaHandler,
    signal?: AbortSignal
  ): Promise<ProviderResult>;
}

export interface OpenAICompatibleConfig {
  id: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  production: boolean;
}

export class ProviderNotConfiguredError extends Error {
  constructor() { super("MODEL_PROVIDER_NOT_CONFIGURED"); this.name = "ProviderNotConfiguredError"; }
}

type StreamToolAccumulator = { id: string; name: string; arguments: string };

export class OpenAICompatibleProvider implements ModelProvider {
  readonly id: string;
  private readonly endpoint: string;

  constructor(private readonly config: OpenAICompatibleConfig) {
    this.id = config.id;
    const url = new URL(config.baseUrl);
    if (url.protocol !== "https:" && (config.production || !["localhost", "127.0.0.1"].includes(url.hostname))) {
      throw new Error("AI_BASE_URL must use HTTPS except for local development");
    }
    this.endpoint = url.toString().replace(/\/$/, "") + (url.pathname.endsWith("/v1") ? "/chat/completions" : "/v1/chat/completions");
    if (!config.apiKey || !config.model) throw new ProviderNotConfiguredError();
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1_000 || config.timeoutMs > 300_000) {
      throw new Error("AI_TIMEOUT_MS must be between 1000 and 300000");
    }
  }

  private headers(accept: string): HeadersInit {
    return {
      authorization: `Bearer ${this.config.apiKey}`,
      "content-type": "application/json",
      accept
    };
  }

  async complete(messages: ProviderMessage[], tools: Array<Record<string, unknown>>): Promise<ProviderResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: this.headers("application/json"),
        body: JSON.stringify({
          model: this.config.model,
          messages,
          tools,
          tool_choice: "auto",
          temperature: 0.1
        }),
        signal: controller.signal
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`MODEL_PROVIDER_HTTP_${response.status}:${detail.slice(0, 400)}`);
      }
      const payload: unknown = await response.json();
      if (!payload || typeof payload !== "object" || !("choices" in payload) || !Array.isArray(payload.choices)) {
        throw new Error("INVALID_MODEL_PROVIDER_RESPONSE");
      }
      const choice = payload.choices[0] as {
        finish_reason?: unknown;
        message?: { content?: unknown; tool_calls?: unknown };
      } | undefined;
      if (!choice?.message) throw new Error("MODEL_PROVIDER_EMPTY_RESPONSE");
      const content = typeof choice.message.content === "string" ? choice.message.content : null;
      const rawCalls = Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls : [];
      const toolCalls = rawCalls.flatMap((raw): ProviderResult["toolCalls"] => {
        if (!raw || typeof raw !== "object") return [];
        const item = raw as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
        if (typeof item.id !== "string" || typeof item.function?.name !== "string" || typeof item.function.arguments !== "string") return [];
        return [{ id: item.id, name: item.function.name, arguments: item.function.arguments }];
      });
      return {
        content,
        toolCalls,
        finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : null
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async streamComplete(
    messages: ProviderMessage[],
    tools: Array<Record<string, unknown>>,
    onTextDelta: TextDeltaHandler,
    callerSignal?: AbortSignal
  ): Promise<ProviderResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("MODEL_PROVIDER_TIMEOUT")), this.config.timeoutMs);
    const abortFromCaller = () => controller.abort(callerSignal?.reason ?? new Error("REQUEST_ABORTED"));
    if (callerSignal?.aborted) abortFromCaller();
    else callerSignal?.addEventListener("abort", abortFromCaller, { once: true });

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: this.headers("text/event-stream"),
        body: JSON.stringify({
          model: this.config.model,
          messages,
          tools,
          tool_choice: "auto",
          temperature: 0.1,
          stream: true
        }),
        signal: controller.signal
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`MODEL_PROVIDER_HTTP_${response.status}:${detail.slice(0, 400)}`);
      }
      if (!response.body) throw new Error("MODEL_PROVIDER_STREAM_BODY_MISSING");

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      const toolParts = new Map<number, StreamToolAccumulator>();
      let buffer = "";
      let content = "";
      let finishReason: string | null = null;
      let totalBytes = 0;
      const maxStreamBytes = 4 * 1024 * 1024;

      const consumeFrame = (frame: string): void => {
        const data = frame.split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data || data === "[DONE]") return;

        let payload: unknown;
        try {
          payload = JSON.parse(data);
        } catch {
          throw new Error("INVALID_MODEL_PROVIDER_STREAM_EVENT");
        }
        if (!payload || typeof payload !== "object" || !("choices" in payload) || !Array.isArray(payload.choices)) return;
        const choice = payload.choices[0] as {
          delta?: { content?: unknown; tool_calls?: unknown };
          finish_reason?: unknown;
        } | undefined;
        if (!choice) return;

        if (typeof choice.delta?.content === "string" && choice.delta.content.length) {
          content += choice.delta.content;
          onTextDelta(choice.delta.content);
        }
        if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;

        if (Array.isArray(choice.delta?.tool_calls)) {
          for (const raw of choice.delta.tool_calls) {
            if (!raw || typeof raw !== "object") continue;
            const part = raw as {
              index?: unknown;
              id?: unknown;
              function?: { name?: unknown; arguments?: unknown };
            };
            const index = typeof part.index === "number" && Number.isInteger(part.index) && part.index >= 0
              ? part.index : toolParts.size;
            const current = toolParts.get(index) ?? { id: "", name: "", arguments: "" };
            if (typeof part.id === "string") current.id = part.id;
            if (typeof part.function?.name === "string") current.name += part.function.name;
            if (typeof part.function?.arguments === "string") current.arguments += part.function.arguments;
            toolParts.set(index, current);
          }
        }
      };

      while (true) {
        if (controller.signal.aborted) throw controller.signal.reason ?? new Error("REQUEST_ABORTED");
        const chunk = await reader.read();
        if (chunk.done) break;
        totalBytes += chunk.value.byteLength;
        if (totalBytes > maxStreamBytes) throw new Error("MODEL_PROVIDER_STREAM_TOO_LARGE");
        buffer += decoder.decode(chunk.value, { stream: true });

        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          consumeFrame(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) consumeFrame(buffer);

      const toolCalls = [...toolParts.values()]
        .filter((part) => part.id && part.name)
        .map((part) => ({ id: part.id, name: part.name, arguments: part.arguments }));
      return { content: content || null, toolCalls, finishReason };
    } finally {
      if (reader) await reader.cancel().catch(() => undefined);
      clearTimeout(timeout);
      callerSignal?.removeEventListener("abort", abortFromCaller);
    }
  }
}

function isRetryableProviderError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return true;
  return /MODEL_PROVIDER_HTTP_(408|425|429|5\\d\\d):/.test(error.message) ||
    /MODEL_PROVIDER_TIMEOUT|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/i.test(error.message);
}

/**
 * Ordered provider failover. Failover is opt-in because it sends the same prompt
 * and tool context to another external provider. During streaming, failover is
 * allowed only before any user-visible text has been emitted.
 */
export class ProviderFailover implements ModelProvider {
  readonly id: string;

  constructor(private readonly providers: readonly ModelProvider[]) {
    if (providers.length < 2) throw new Error("PROVIDER_FAILOVER_REQUIRES_MULTIPLE_PROVIDERS");
    const ids = providers.map((provider) => provider.id);
    if (new Set(ids).size !== ids.length) throw new Error("DUPLICATE_AI_PROVIDER_ID");
    this.id = "provider-failover:" + ids.join(",");
  }

  async complete(messages: ProviderMessage[], tools: Array<Record<string, unknown>>): Promise<ProviderResult> {
    let lastError: unknown;
    for (let index = 0; index < this.providers.length; index += 1) {
      const provider = this.providers[index]!;
      try {
        return await provider.complete(messages, tools);
      } catch (error) {
        lastError = error;
        if (index === this.providers.length - 1 || !isRetryableProviderError(error)) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("MODEL_PROVIDERS_EXHAUSTED");
  }

  async streamComplete(
    messages: ProviderMessage[],
    tools: Array<Record<string, unknown>>,
    onTextDelta: TextDeltaHandler,
    signal?: AbortSignal
  ): Promise<ProviderResult> {
    let lastError: unknown;
    for (let index = 0; index < this.providers.length; index += 1) {
      if (signal?.aborted) throw signal.reason ?? new Error("REQUEST_ABORTED");
      const provider = this.providers[index]!;
      let emittedText = false;
      const relayDelta: TextDeltaHandler = (delta) => {
        if (delta) {
          emittedText = true;
          onTextDelta(delta);
        }
      };
      try {
        if (provider.streamComplete) {
          return await provider.streamComplete(messages, tools, relayDelta, signal);
        }
        const result = await provider.complete(messages, tools);
        if (result.content) relayDelta(result.content);
        return result;
      } catch (error) {
        lastError = error;
        if (
          emittedText ||
          signal?.aborted ||
          index === this.providers.length - 1 ||
          !isRetryableProviderError(error)
        ) {
          throw error;
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error("MODEL_PROVIDERS_EXHAUSTED");
  }
}

type RegisteredProviderConfig = {
  id: string;
  baseUrl: string;
  apiKeyEnv: string;
  model: string;
  timeoutMs?: number;
};

function configuredProviders(raw: string, env: NodeJS.ProcessEnv): ModelProvider[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("AGENT_AI_PROVIDERS_JSON_INVALID");
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 5) {
    throw new Error("AGENT_AI_PROVIDERS_JSON_MUST_CONTAIN_1_TO_5_PROVIDERS");
  }

  const configs = parsed.map((entry, index): RegisteredProviderConfig => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("AGENT_AI_PROVIDER_CONFIG_INVALID_" + index);
    }
    const value = entry as Record<string, unknown>;
    if (
      typeof value.id !== "string" ||
      !/^[a-zA-Z0-9._-]{1,64}$/.test(value.id) ||
      typeof value.baseUrl !== "string" ||
      !value.baseUrl ||
      typeof value.apiKeyEnv !== "string" ||
      !/^[A-Z][A-Z0-9_]{2,100}$/.test(value.apiKeyEnv) ||
      typeof value.model !== "string" ||
      !value.model ||
      (value.timeoutMs !== undefined && (
        typeof value.timeoutMs !== "number" ||
        !Number.isInteger(value.timeoutMs) ||
        value.timeoutMs < 1_000 ||
        value.timeoutMs > 300_000
      ))
    ) {
      throw new Error("AGENT_AI_PROVIDER_CONFIG_INVALID_" + index);
    }
    if ("apiKey" in value || "secret" in value) {
      throw new Error("AI_PROVIDER_SECRETS_MUST_USE_ENV_REFERENCES");
    }
    return {
      id: value.id,
      baseUrl: value.baseUrl,
      apiKeyEnv: value.apiKeyEnv,
      model: value.model,
      ...(typeof value.timeoutMs === "number" ? { timeoutMs: value.timeoutMs } : {})
    };
  });

  if (new Set(configs.map((item) => item.id)).size !== configs.length) {
    throw new Error("DUPLICATE_AI_PROVIDER_ID");
  }
  return configs.map((item) => {
    const apiKey = env[item.apiKeyEnv] ?? "";
    if (!apiKey) throw new Error("MISSING_AI_PROVIDER_SECRET_" + item.apiKeyEnv);
    return new OpenAICompatibleProvider({
      id: item.id,
      baseUrl: item.baseUrl,
      apiKey,
      model: item.model,
      timeoutMs: item.timeoutMs ?? Number(env.AGENT_AI_TIMEOUT_MS ?? "45000"),
      production: env.NODE_ENV === "production"
    });
  });
}

export function createModelProvider(env: NodeJS.ProcessEnv): ModelProvider | undefined {
  const registry = env.AGENT_AI_PROVIDERS_JSON?.trim();
  const legacyBaseUrl = env.AGENT_AI_BASE_URL ?? "";
  const legacyApiKey = env.AGENT_AI_API_KEY ?? "";
  const legacyModel = env.AGENT_AI_MODEL ?? "";

  if (registry) {
    if (legacyBaseUrl || legacyApiKey || legacyModel) {
      throw new Error("Configure either AGENT_AI_PROVIDERS_JSON or the legacy single-provider variables, not both");
    }
    const providers = configuredProviders(registry, env);
    if (providers.length === 1) return providers[0];
    if (env.AGENT_AI_ALLOW_PROVIDER_FAILOVER !== "true") return providers[0];
    return new ProviderFailover(providers);
  }

  if (!legacyBaseUrl && !legacyApiKey && !legacyModel) return undefined;
  if (!legacyBaseUrl || !legacyApiKey || !legacyModel) {
    throw new Error("AGENT_AI_BASE_URL, AGENT_AI_API_KEY and AGENT_AI_MODEL must be configured together");
  }
  return new OpenAICompatibleProvider({
    id: env.AGENT_AI_PROVIDER_ID ?? "organization-model",
    baseUrl: legacyBaseUrl,
    apiKey: legacyApiKey,
    model: legacyModel,
    timeoutMs: Number(env.AGENT_AI_TIMEOUT_MS ?? "45000"),
    production: env.NODE_ENV === "production"
  });
}
