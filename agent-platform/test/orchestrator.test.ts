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


class SpecialistProvider implements ModelProvider {
  readonly id = "specialist-test-provider";
  readonly workerCalls: string[] = [];
  coordinatorCalls = 0;

  async complete(messages: ProviderMessage[], tools: Array<Record<string, unknown>>): Promise<ProviderResult> {
    const system = messages[0]?.content ?? "";
    if (system.includes("specialist worker")) {
      assert.equal(tools.length, 0, "specialist workers must not receive tools");
      this.workerCalls.push(system);
      const isLegal = system.includes("پژوهشگر حقوقی");
      return {
        content: isLegal
          ? "گزارش حقوقی: باید ماده و نسخه لازم‌الاجرا از منبع رسمی بررسی شود."
          : "گزارش قرارداد: موضوع، طرفین، مبلغ و زمان‌بندی باید تطبیق داده شوند.",
        finishReason: "stop",
        toolCalls: []
      };
    }
    this.coordinatorCalls += 1;
    return {
      content: "درخواست از دو متخصص مستقل بررسی شد؛ منابع و مفاد قرارداد باید تکمیل شوند.",
      finishReason: "stop",
      toolCalls: []
    };
  }
}

test("orchestrator runs selected specialists independently and passes their reports to the coordinator", async () => {
  const store = new MemoryAgentStore();
  const provider = new SpecialistProvider();
  const orchestrator = new AgentOrchestrator(
    store,
    provider,
    new ToolRegistry(store, new LegalKnowledgeService(store))
  );
  const actor: Principal = {
    subject: "legal-user",
    tenantId: "tenant-specialists",
    scopes: ["legal:read", "contracts:draft"],
    roles: ["user"]
  };

  const result = await orchestrator.chat(actor, {
    message: "قانون مرتبط با این قرارداد خدمات را بررسی کن."
  });

  assert.deepEqual(new Set(result.specialistAgents), new Set(["legal-research", "contract-drafting"]));
  assert.equal(result.specialistReports.length, 2);
  assert.ok(result.specialistReports.every((report) => report.status === "completed"));
  assert.equal(provider.workerCalls.length, 2);
  assert.equal(provider.coordinatorCalls, 1);
  assert.match(result.specialistReports.map((report) => report.summary).join("\\n"), /گزارش حقوقی/);
  assert.match(result.specialistReports.map((report) => report.summary).join("\\n"), /گزارش قرارداد/);

  const audit = store.auditEvents();
  assert.equal(audit.filter((event) => event.eventType === "agent.specialist.completed").length, 2);
});

test("requests without a matching specialist keyword do not force the legal specialist", async () => {
  const store = new MemoryAgentStore();
  const provider = new SpecialistProvider();
  const orchestrator = new AgentOrchestrator(
    store,
    provider,
    new ToolRegistry(store, new LegalKnowledgeService(store))
  );
  const actor: Principal = {
    subject: "general-user",
    tenantId: "tenant-general",
    scopes: ["agent:chat"],
    roles: ["user"]
  };
  const result = await orchestrator.chat(actor, { message: "سلام، وضعیت کلی سامانه چیست؟" });
  assert.equal(result.specialistAgents.length, 0);
  assert.equal(result.specialistReports.length, 0);
  assert.equal(provider.workerCalls.length, 0);
  assert.equal(provider.coordinatorCalls, 1);
});
