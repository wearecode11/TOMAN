import test from "node:test";
import assert from "node:assert/strict";
import { OpenAICompatibleProvider } from "../src/provider.ts";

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
    const frames = events.map((event) => `data: ${JSON.stringify(event)}\\n\\n`).concat("data: [DONE]\\n\\n");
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
        controller.enqueue(new TextEncoder().encode("data: {not-json}\\n\\n"));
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
