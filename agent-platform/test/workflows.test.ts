import test from "node:test";
import assert from "node:assert/strict";
import { MemoryAgentStore } from "../src/store.ts";
import { WorkflowService } from "../src/workflows.ts";
import type { WorkflowRecord } from "../src/workflows.ts";
import type { PendingApproval } from "../src/types.ts";
import { randomUUID } from "node:crypto";
import type { Principal } from "../src/types.ts";

const actor: Principal = {
  subject: "workflow-owner",
  tenantId: "tenant-workflows",
  scopes: ["workflow:create", "workflow:read", "workflow:write"],
  roles: ["user"]
};

const plan = {
  title: "قرارداد حمل و تحویل محموله",
  goal: "تهیه قرارداد، بررسی مدارک، هماهنگی حمل و ثبت وضعیت تحویل",
  conversationId: "conversation-12345",
  steps: [
    {
      id: "research",
      title: "بررسی مقررات و شرایط",
      description: "منابع حقوقی و مجوزهای لازم برای مسیر و کالا بررسی شود.",
      actionClass: "read_only",
      dependsOn: [],
      requiredInputs: ["مبدأ و مقصد", "نوع کالا"]
    },
    {
      id: "draft",
      title: "تهیه پیش‌نویس قرارداد",
      description: "پیش‌نویس قرارداد براساس اطلاعات تأییدشده تهیه شود.",
      actionClass: "draft_only",
      dependsOn: ["research"],
      requiredInputs: ["نام طرفین", "مبلغ قرارداد", "زمان تحویل"]
    },
    {
      id: "booking",
      title: "رزرو حمل و ثبت سفارش",
      description: "پس از انتخاب شرکت حمل، درخواست رزرو با تأیید صاحب حساب ارسال شود.",
      actionClass: "requires_human_approval",
      dependsOn: ["draft"],
      requiredInputs: ["شرکت حمل منتخب", "قیمت نهایی", "رضایت ارسال"]
    }
  ]
};

test("workflow plans are tenant-owned, ordered and start as drafts without executing actions", async () => {
  const store = new MemoryAgentStore();
  const service = new WorkflowService(store);
  const workflow = await service.create(actor, plan);
  assert.equal(workflow.status, "draft");
  assert.equal(workflow.steps.length, 3);
  assert.equal(workflow.steps[0]?.status, "pending");
  assert.equal(workflow.steps[2]?.actionClass, "requires_human_approval");
  assert.match(workflow.history[0]?.note ?? "", /no external action was executed/);
  assert.equal((await service.get(actor, workflow.id)).id, workflow.id);
  const other = { ...actor, subject: "another-user" };
  await assert.rejects(() => service.get(other, workflow.id), /WORKFLOW_NOT_FOUND/);
});

test("workflow plans reject duplicate, self-referential and forward dependencies", async () => {
  const service = new WorkflowService(new MemoryAgentStore());
  await assert.rejects(() => service.create(actor, {
    ...plan,
    steps: [{ ...plan.steps[0], dependsOn: ["research"] }]
  }), /WORKFLOW_DEPENDENCY_MUST_REFERENCE_AN_EARLIER_STEP/);
  await assert.rejects(() => service.create(actor, {
    ...plan,
    steps: [
      { ...plan.steps[0], id: "same" },
      { ...plan.steps[1], id: "same", dependsOn: [] }
    ]
  }), /DUPLICATE_WORKFLOW_STEP_ID/);
  await assert.rejects(() => service.create(actor, {
    ...plan,
    steps: [
      { ...plan.steps[0], id: "first", dependsOn: ["second"] },
      { ...plan.steps[1], id: "second", dependsOn: [] }
    ]
  }), /WORKFLOW_DEPENDENCY_MUST_REFERENCE_AN_EARLIER_STEP/);
});

test("workflow steps enforce dependency order and preserve owner-reported completion", async () => {
  const store = new MemoryAgentStore();
  const service = new WorkflowService(store);
  const workflow = await service.create(actor, plan);
  await service.activate(actor, workflow.id);

  await assert.rejects(
    () => service.updateStep(actor, workflow.id, "draft", { status: "in_progress" }),
    /WORKFLOW_DEPENDENCIES_NOT_COMPLETED/
  );

  await service.updateStep(actor, workflow.id, "research", { status: "in_progress" });
  await service.updateStep(actor, workflow.id, "research", {
    status: "completed_reported",
    note: "گزارش منابع و بررسی اولیه آماده شد."
  });
  const started = await service.updateStep(actor, workflow.id, "draft", { status: "in_progress" });
  assert.equal(started.steps[1]?.status, "in_progress");

  await service.updateStep(actor, workflow.id, "draft", {
    status: "completed_reported",
    note: "پیش‌نویس تولید و برای بازبینی ذخیره شد."
  });
  await service.updateStep(actor, workflow.id, "booking", { status: "in_progress" });
  const approvalId = randomUUID();
  const approval: PendingApproval = {
    id: approvalId,
    tenantId: actor.tenantId,
    ownerId: actor.subject,
    toolName: "carrier_booking",
    risk: "external",
    summary: "رزرو حمل پس از تأیید کاربر",
    input: { provider: "candidate-only", shipmentId: "shipment-1" },
    status: "pending",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  };
  await store.put(actor.tenantId, actor.subject, "approval", approvalId, approval);
  const waiting = await service.updateStep(actor, workflow.id, "booking", {
    status: "waiting_for_approval",
    note: "رزرو حمل اثر بیرونی دارد و منتظر رضایت صریح است.",
    approvalId
  });
  assert.equal(waiting.steps[2]?.status, "waiting_for_approval");
  await assert.rejects(
    () => service.updateStep(actor, workflow.id, "booking", {
      status: "completed_reported",
      note: "رزرو شد."
    }),
    /WORKFLOW_STEP_CANNOT_BE_REPORTED_COMPLETE/
  );
  await store.put(actor.tenantId, actor.subject, "approval", approvalId, {
    ...approval, status: "approved", decidedAt: new Date().toISOString(), decisionBy: actor.subject
  });
  const resumed = await service.updateStep(actor, workflow.id, "booking", { status: "in_progress" });
  assert.equal(resumed.steps[2]?.status, "in_progress");
  assert.equal(resumed.steps[2]?.approvalId, approvalId);
  const completed = await service.updateStep(actor, workflow.id, "booking", {
    status: "completed_reported",
    note: "مالک حساب اعلام کرد عملیات حمل از کانال مجاز انجام شده است."
  });
  assert.equal(completed.status, "completed_reported");
  assert.equal(completed.steps[2]?.completionBasis, "owner_reported");
  assert.equal((await store.get<WorkflowRecord>("tenant-workflows", "workflow-owner", "workflow", workflow.id))?.revision, completed.revision);
});

test("workflow can be paused, resumed and cancelled; history remains auditable", async () => {
  const store = new MemoryAgentStore();
  const service = new WorkflowService(store);
  const workflow = await service.create(actor, plan);
  await service.activate(actor, workflow.id);
  const paused = await service.pause(actor, workflow.id, "انتظار برای دریافت مدارک از کاربر.");
  assert.equal(paused.status, "paused");
  const resumed = await service.activate(actor, workflow.id);
  assert.equal(resumed.status, "active");
  const cancelled = await service.cancel(actor, workflow.id, "کاربر درخواست را لغو کرد.");
  assert.equal(cancelled.status, "cancelled");
  assert.ok(cancelled.history.some((event) => event.type === "workflow.paused"));
  assert.ok(cancelled.history.some((event) => event.type === "workflow.cancelled"));
  assert.ok(store.auditEvents().some((event) => event.eventType === "workflow.cancelled"));
});

test("workflow creation requires explicit tenant scope", async () => {
  const service = new WorkflowService(new MemoryAgentStore());
  await assert.rejects(() => service.create({ ...actor, scopes: ["agent:chat"] }, plan), /INSUFFICIENT_SCOPE:workflow:create/);
});
