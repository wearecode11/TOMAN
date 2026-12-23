import test from "node:test";
import assert from "node:assert/strict";
import { AgentOrchestrator } from "../src/orchestrator.ts";
import { MemoryAgentStore } from "../src/store.ts";
import { LegalKnowledgeService } from "../src/legal.ts";
import { ToolRegistry } from "../src/tools.ts";
import type { ModelProvider } from "../src/provider.ts";
import type { ProviderMessage, ProviderResult, Principal } from "../src/types.ts";

class DraftProvider implements ModelProvider {
  readonly id = "test-provider";
  private calls = 0;
  async complete(_messages: ProviderMessage[], _tools: Array<Record<string, unknown>>): Promise<ProviderResult> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: null,
        finishReason: "tool_calls",
        toolCalls: [{
          id: "call-document-draft",
          name: "document_draft_prepare",
          arguments: JSON.stringify({
            title: "جلسه هماهنگی حمل",
            documentType: "meeting_minutes",
            purpose: "ثبت تصمیم‌های جلسه حمل",
            sections: [{ heading: "تصمیم‌ها", body: "برنامه حمل به‌صورت آزمایشی بررسی شود." }]
          })
        }]
      };
    }
    return { content: "پیش‌نویس سند آماده شد؛ لطفاً آن را بررسی کنید.", finishReason: "stop", toolCalls: [] };
  }
}

test("orchestrator persists a draft-only artifact and returns only its private metadata", async () => {
  const store = new MemoryAgentStore();
  const legal = new LegalKnowledgeService(store);
  const tools = new ToolRegistry(store, legal);
  const orchestrator = new AgentOrchestrator(store, new DraftProvider(), tools);
  const actor: Principal = {
    subject: "author-1",
    tenantId: "tenant-artifacts",
    scopes: ["documents:draft"],
    roles: ["user"]
  };

  const result = await orchestrator.chat(actor, { message: "صورت‌جلسه این جلسه را آماده کن." });
  assert.equal(result.artifacts.length, 1);
  assert.equal(result.artifacts[0]?.status, "draft_only");
  assert.equal(result.artifacts[0]?.title, "جلسه هماهنگی حمل");
  assert.equal(result.requiresHumanReview, true);

  const full = await store.get<{
    content: string;
    status: string;
    ownerId: string;
    tenantId: string;
  }>(actor.tenantId, actor.subject, "artifact", result.artifacts[0]!.id);
  assert.equal(full?.status, "draft_only");
  assert.equal(full?.ownerId, actor.subject);
  assert.equal(full?.tenantId, actor.tenantId);
  assert.match(full?.content ?? "", /تصمیم‌ها/);
  assert.equal(await store.get(actor.tenantId, "another-user", "artifact", result.artifacts[0]!.id), undefined);
});
