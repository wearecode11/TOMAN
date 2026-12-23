import type { ProviderMessage, ProviderResult } from "./types.ts";

export interface ModelProvider {
  readonly id: string;
  complete(messages: ProviderMessage[], tools: Array<Record<string, unknown>>): Promise<ProviderResult>;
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
  }

  async complete(messages: ProviderMessage[], tools: Array<Record<string, unknown>>): Promise<ProviderResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: {
          "authorization": `Bearer ${this.config.apiKey}`,
          "content-type": "application/json",
          "accept": "application/json"
        },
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
