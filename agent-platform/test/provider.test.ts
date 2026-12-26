import test from "node:test";
import assert from "node:assert/strict";
import { OpenAICompatibleProvider, ProviderFailover, createModelProvider } from "../src/provider.ts";

test("OpenAI-compatible streaming provider emits text and reassembles fragmented tool calls", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const events = [
    { choices: [{ delta: { content: "سلام " } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", function: { name: "legal_", arguments: "{\"q\":" } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "sources_search", arguments: "\"قانون\"}" } }] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] }
  ];
  globalThis.fetch = async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as { stream?: boolean; model?: string };
    assert.equal(request.stream, true);
    assert.equal(request.model, "test-model");
    const encoder = new TextEncoder();
    const frames = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).concat("data: [DONE]\n\n");
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) {
          const bytes = encoder.encode(frame);
          controller.enqueue(bytes.slice(0, Math.min(7, bytes.length)));
          controller.enqueue(bytes.slice(Math.min(7, bytes.length)));
        }
        controller.close();
      }
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  const provider = new OpenAICompatibleProvider({
    id: "test",
    baseUrl: "https://api.example.test/v1",
    apiKey: "test-key",
    model: "test-model",
    timeoutMs: 10_000,
    production: true
  });
  const deltas: string[] = [];
  const result = await provider.streamComplete([], [], (delta) => deltas.push(delta));

  assert.equal(deltas.join(""), "سلام ");
  assert.equal(result.content, "سلام ");
  assert.equal(result.finishReason, "tool_calls");
  assert.deepEqual(result.toolCalls, [{
    id: "call-1",
    name: "legal_sources_search",
    arguments: "{\"q\":\"قانون\"}"
  }]);
});

test("OpenAI-compatible streaming provider rejects malformed event payloads", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: {not-json}\n\n"));
        controller.close();
      }
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
  const provider = new OpenAICompatibleProvider({
    id: "test",
    baseUrl: "https://api.example.test/v1",
    apiKey: "test-key",
    model: "test-model",
    timeoutMs: 10_000,
    production: true
  });
  await assert.rejects(() => provider.streamComplete([], [], () => undefined), /INVALID_MODEL_PROVIDER_STREAM_EVENT/);
});


class StubProvider {
  calls = 0;
  streamCalls = 0;
  constructor(readonly id: string, private readonly failure?: Error) {}
  async complete() {
    this.calls += 1;
    if (this.failure) throw this.failure;
    return { content: this.id + " response", toolCalls: [], finishReason: "stop" };
  }
  async streamComplete(_messages: unknown[], _tools: unknown[], onTextDelta: (delta: string) => void) {
    this.streamCalls += 1;
    if (this.failure) throw this.failure;
    onTextDelta(this.id + " stream");
    return { content: this.id + " stream", toolCalls: [], finishReason: "stop" };
  }
}

test("provider failover retries transient errors and preserves configured order", async () => {
  const primary = new StubProvider("primary", new Error("MODEL_PROVIDER_HTTP_503:unavailable"));
  const secondary = new StubProvider("secondary");
  const router = new ProviderFailover([primary, secondary] as never);
  const result = await router.complete([], []);
  assert.equal(primary.calls, 1);
  assert.equal(secondary.calls, 1);
  assert.equal(result.content, "secondary response");
});

test("streaming provider failover is allowed only before user-visible text is emitted", async () => {
  const unavailable = new StubProvider("primary", new Error("MODEL_PROVIDER_HTTP_429:busy"));
  const secondary = new StubProvider("secondary");
  const router = new ProviderFailover([unavailable, secondary] as never);
  const deltas: string[] = [];
  const result = await router.streamComplete([], [], (delta) => deltas.push(delta));
  assert.equal(result.content, "secondary stream");
  assert.deepEqual(deltas, ["secondary stream"]);

  const partial = {
    id: "partial",
    async complete() { throw new Error("MODEL_PROVIDER_HTTP_503:unavailable"); },
    async streamComplete(_messages: unknown[], _tools: unknown[], onTextDelta: (delta: string) => void) {
      onTextDelta("partial answer");
      throw new Error("MODEL_PROVIDER_HTTP_503:stream interrupted");
    }
  };
  const shouldNotRun = new StubProvider("secondary");
  const guarded = new ProviderFailover([partial, shouldNotRun] as never);
  await assert.rejects(() => guarded.streamComplete([], [], () => undefined), /stream interrupted/);
  assert.equal(shouldNotRun.streamCalls, 0);
});

test("provider registry keeps API secrets in environment references and requires opt-in failover", () => {
  const registry = JSON.stringify([
    { id: "primary", baseUrl: "https://primary.example/v1", apiKeyEnv: "AGENT_AI_PRIMARY_KEY", model: "primary-model" },
    { id: "secondary", baseUrl: "https://secondary.example/v1", apiKeyEnv: "AGENT_AI_SECONDARY_KEY", model: "secondary-model" }
  ]);
  const env = {
    NODE_ENV: "test",
    AGENT_AI_PROVIDERS_JSON: registry,
    AGENT_AI_PRIMARY_KEY: "primary-secret",
    AGENT_AI_SECONDARY_KEY: "secondary-secret"
  } as NodeJS.ProcessEnv;
  assert.ok(createModelProvider(env) instanceof OpenAICompatibleProvider);
  assert.ok(createModelProvider({ ...env, AGENT_AI_ALLOW_PROVIDER_FAILOVER: "true" }) instanceof ProviderFailover);
  assert.throws(() => createModelProvider({
    NODE_ENV: "test",
    AGENT_AI_PROVIDERS_JSON: JSON.stringify([{
      id: "bad",
      baseUrl: "https://provider.example/v1",
      apiKeyEnv: "AGENT_AI_BAD_KEY",
      apiKey: "must-not-be-inline",
      model: "model"
    }]),
    AGENT_AI_BAD_KEY: "secret"
  } as NodeJS.ProcessEnv), /AI_PROVIDER_SECRETS_MUST_USE_ENV_REFERENCES/);
});
