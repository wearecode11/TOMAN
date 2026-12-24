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

export function createModelProvider(env: NodeJS.ProcessEnv): ModelProvider | undefined {
  const baseUrl = env.AGENT_AI_BASE_URL ?? "";
  const apiKey = env.AGENT_AI_API_KEY ?? "";
  const model = env.AGENT_AI_MODEL ?? "";
  if (!baseUrl && !apiKey && !model) return undefined;
  if (!baseUrl || !apiKey || !model) throw new Error("AGENT_AI_BASE_URL, AGENT_AI_API_KEY and AGENT_AI_MODEL must be configured together");
  return new OpenAICompatibleProvider({
    id: env.AGENT_AI_PROVIDER_ID ?? "organization-model",
    baseUrl,
    apiKey,
    model,
    timeoutMs: Number(env.AGENT_AI_TIMEOUT_MS ?? "45000"),
    production: env.NODE_ENV === "production"
  });
}
