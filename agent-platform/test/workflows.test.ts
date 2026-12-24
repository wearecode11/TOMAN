import test from "node:test";
import assert from "node:assert/strict";
import { MemoryAgentStore } from "../src/store.ts";
import { WorkflowService } from "../src/workflows.ts";
import { MemoryAgentJobQueue } from "../src/jobs.ts";
import { AgentJobWorker, ExecutionGateway, type ActionExecutor } from "../src/execution.ts";
import { AgentNotificationService } from "../src/notifications.ts";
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


test("workflow revision CAS rejects a stale concurrent lifecycle update", async () => {
  const store = new MemoryAgentStore();
  const firstService = new WorkflowService(store);
  const secondService = new WorkflowService(store);
  const workflow = await firstService.create(actor, plan);

  const outcomes = await Promise.allSettled([
    firstService.activate(actor, workflow.id),
    secondService.cancel(actor, workflow.id, "درخواست لغو هم‌زمان برای تست رقابت")
  ]);
  assert.equal(outcomes.filter((item) => item.status === "fulfilled").length, 1);
  const rejected = outcomes.find((item): item is PromiseRejectedResult => item.status === "rejected");
  assert.match(String(rejected?.reason), /WORKFLOW_REVISION_CONFLICT/);

  const latest = await firstService.get(actor, workflow.id);
  assert.equal(latest.revision, 2);
  assert.equal(latest.history.filter((event) =>
    event.type === "workflow.activated" || event.type === "workflow.cancelled"
  ).length, 1);
});

test("ExecutionGateway job result is bound to the workflow step and owner confirmation remains separate", async () => {
  const store = new MemoryAgentStore();
  const queue = new MemoryAgentJobQueue();
  const workflows = new WorkflowService(store, queue);
  const executionActor = {
    ...actor,
    scopes: [...actor.scopes, "actions:execute", "execution:read"]
  };
  const workflow = await workflows.create(actor, {
    ...plan,
    steps: [{
      id: "booking",
      title: "رزرو خدمت",
      description: "پس از تأیید مالک، عملیات رزرو انجام شود.",
      actionClass: "external",
      dependsOn: [],
      requiredInputs: ["انتخاب ارائه‌دهنده"]
    }]
  });
  await workflows.activate(actor, workflow.id);

  const approvalId = randomUUID();
  const approval: PendingApproval = {
    id: approvalId,
    tenantId: actor.tenantId,
    ownerId: actor.subject,
    toolName: "carrier_booking",
    risk: "external",
    summary: "رزرو پس از تأیید صریح مالک",
    input: { shipmentId: "shipment-workflow-1", priceMinor: 12500 },
    status: "pending",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 120_000).toISOString()
  };
  await store.put(actor.tenantId, actor.subject, "approval", approvalId, approval);
  await workflows.updateStep(actor, workflow.id, "booking", { status: "in_progress" });
  await workflows.updateStep(actor, workflow.id, "booking", {
    status: "waiting_for_approval",
    note: "این عملیات بیرونی به تأیید انسانی نیاز دارد.",
    approvalId
  });
  await store.put(actor.tenantId, actor.subject, "approval", approvalId, {
    ...approval, status: "approved", decidedAt: new Date().toISOString(), decisionBy: actor.subject
  });
  await workflows.updateStep(actor, workflow.id, "booking", { status: "in_progress" });

  const destination = new Map<string, unknown>();
  const executor: ActionExecutor = {
    toolName: "carrier_booking",
    idempotency: {
      strategy: "destination-enforced",
      namespace: "test.workflow-carrier",
      retentionMs: 48 * 60 * 60 * 1000
    },
    async lookup(context) {
      const result = destination.get(context.idempotencyKey);
      return result === undefined ? { state: "not_found" } : { state: "completed", result };
    },
    async execute(input, context) {
      assert.equal(input.shipmentId, "shipment-workflow-1");
      const result = { accepted: true, bookingReference: "WF-BOOKING-1" };
      destination.set(context.idempotencyKey, result);
      return result;
    }
  };
  const gateway = new ExecutionGateway(
    store,
    queue,
    [executor],
    async (job) => workflows.syncExecutionJob(job, job.status === "running")
  );
  const approvalForStep = await workflows.approvalForDispatch(executionActor, workflow.id, "booking");
  assert.equal(approvalForStep.approvalId, approvalId);
  const job = await gateway.dispatch(executionActor, approvalForStep.approvalId, {
    workflowId: workflow.id,
    stepId: "booking"
  }, approvalForStep.retryPolicy);
  await workflows.syncExecutionJob(job);
  assert.equal((await workflows.get(actor, workflow.id)).steps[0]?.execution?.status, "queued");

  const worker = new AgentJobWorker(queue, gateway, {
    workerId: "workflow-integration-worker",
    leaseMs: 10_000,
    pollIntervalMs: 100
  });
  await worker.processOnce();

  const afterExecution = await workflows.get(actor, workflow.id);
  const step = afterExecution.steps[0]!;
  assert.equal(step.status, "in_progress");
  assert.equal(step.execution?.jobId, job.id);
  assert.equal(step.execution?.status, "succeeded");
  assert.equal(step.execution?.attempts, 1);
  assert.match(step.execution?.resultDigest ?? "", /^[0-9a-f]{64}$/);
  assert.equal(step.completionBasis, undefined);

  const completed = await workflows.updateStep(actor, workflow.id, "booking", {
    status: "completed_reported",
    note: "خروجی آداپتور بررسی و تکمیل عملیات توسط مالک تأیید شد."
  });
  assert.equal(completed.status, "completed_reported");
  assert.equal(completed.steps[0]?.completionBasis, "owner_reported");
  await worker.close();
});


async function createDispatchableWorkflowFixture() {
  const store = new MemoryAgentStore();
  const queue = new MemoryAgentJobQueue();
  const workflows = new WorkflowService(store, queue);
  const executionActor: Principal = {
    ...actor,
    scopes: [...actor.scopes, "actions:execute", "execution:read"]
  };
  const workflow = await workflows.create(actor, {
    ...plan,
    steps: [{
      id: "booking",
      title: "رزرو خدمت",
      description: "پس از تأیید مالک، عملیات رزرو انجام شود.",
      actionClass: "external",
      dependsOn: [],
      requiredInputs: ["انتخاب ارائه‌دهنده"]
    }]
  });
  await workflows.activate(actor, workflow.id);

  const approvalId = randomUUID();
  const approval: PendingApproval = {
    id: approvalId,
    tenantId: actor.tenantId,
    ownerId: actor.subject,
    toolName: "carrier_booking",
    risk: "external",
    summary: "رزرو پس از تأیید صریح مالک",
    input: { shipmentId: "shipment-workflow-safety", priceMinor: 12500 },
    status: "pending",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 120_000).toISOString()
  };
  await store.put(actor.tenantId, actor.subject, "approval", approvalId, approval);
  await workflows.updateStep(actor, workflow.id, "booking", { status: "in_progress" });
  await workflows.updateStep(actor, workflow.id, "booking", {
    status: "waiting_for_approval",
    note: "این عملیات بیرونی به تأیید انسانی نیاز دارد.",
    approvalId
  });
  await store.put(actor.tenantId, actor.subject, "approval", approvalId, {
    ...approval, status: "approved", decidedAt: new Date().toISOString(), decisionBy: actor.subject
  });
  await workflows.updateStep(actor, workflow.id, "booking", { status: "in_progress" });

  return { store, queue, workflows, executionActor, workflow, approvalId };
}

function createWorkflowTestExecutor(
  execute: ActionExecutor["execute"]
): ActionExecutor {
  return {
    toolName: "carrier_booking",
    idempotency: {
      strategy: "destination-enforced",
      namespace: "test.workflow-carrier-safety",
      retentionMs: 48 * 60 * 60 * 1000
    },
    async lookup() { return { state: "not_found" }; },
    execute
  };
}

test("a paused workflow prevents a queued external job from reaching its adapter", async () => {
  const fixture = await createDispatchableWorkflowFixture();
  let submissions = 0;
  const executor = createWorkflowTestExecutor(async () => {
    submissions += 1;
    return { accepted: true };
  });
  const gateway = new ExecutionGateway(
    fixture.store,
    fixture.queue,
    [executor],
    async (job) => fixture.workflows.syncExecutionJob(job, job.status === "running")
  );
  const approvedStep = await fixture.workflows.approvalForDispatch(
    fixture.executionActor, fixture.workflow.id, "booking"
  );
  const job = await gateway.dispatch(fixture.executionActor, approvedStep.approvalId, {
    workflowId: fixture.workflow.id,
    stepId: "booking"
  }, approvedStep.retryPolicy);
  await fixture.workflows.syncExecutionJob(job);
  await fixture.workflows.pause(actor, fixture.workflow.id, "توقف پیش از شروع عملیات بیرونی.");

  const worker = new AgentJobWorker(fixture.queue, gateway, {
    workerId: "workflow-paused-worker",
    leaseMs: 10_000,
    pollIntervalMs: 100
  });
  await worker.processOnce();

  const savedJob = await fixture.queue.get(
    actor.tenantId, actor.subject, job.id
  );
  const savedWorkflow = await fixture.workflows.get(actor, fixture.workflow.id);
  assert.equal(submissions, 0);
  assert.equal(savedJob?.status, "failed");
  assert.equal(savedJob?.errorCode, "WORKFLOW_NOT_ACTIVE_FOR_EXECUTION");
  assert.equal(savedWorkflow.status, "paused");
  assert.equal(savedWorkflow.steps[0]?.execution?.status, "failed");
  await worker.close();
});

test("a running external operation cannot be falsely cancelled or returned to user-waiting state", async () => {
  const fixture = await createDispatchableWorkflowFixture();
  let markEntered!: () => void;
  let releaseExecution!: () => void;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const executionGate = new Promise<void>((resolve) => { releaseExecution = resolve; });
  const executor = createWorkflowTestExecutor(async () => {
    markEntered();
    await executionGate;
    return { accepted: true, bookingReference: "RUNNING-ONCE-1" };
  });
  const gateway = new ExecutionGateway(
    fixture.store,
    fixture.queue,
    [executor],
    async (job) => fixture.workflows.syncExecutionJob(job, job.status === "running")
  );
  const approvedStep = await fixture.workflows.approvalForDispatch(
    fixture.executionActor, fixture.workflow.id, "booking"
  );
  const job = await gateway.dispatch(fixture.executionActor, approvedStep.approvalId, {
    workflowId: fixture.workflow.id,
    stepId: "booking"
  }, approvedStep.retryPolicy);
  await fixture.workflows.syncExecutionJob(job);
  const worker = new AgentJobWorker(fixture.queue, gateway, {
    workerId: "workflow-running-worker",
    leaseMs: 10_000,
    pollIntervalMs: 100
  });

  const processing = worker.processOnce();
  await entered;
  const duringExecution = await fixture.workflows.get(actor, fixture.workflow.id);
  assert.equal(duringExecution.steps[0]?.execution?.status, "running");
  await assert.rejects(
    () => fixture.workflows.cancel(actor, fixture.workflow.id, "لغو در حین اجرای عملیات"),
    /WORKFLOW_EXECUTION_IN_PROGRESS/
  );
  await assert.rejects(
    () => fixture.workflows.updateStep(actor, fixture.workflow.id, "booking", {
      status: "waiting_for_user",
      note: "درخواست تغییر وضعیت حین اجرای عملیات"
    }),
    /WORKFLOW_EXECUTION_IN_PROGRESS/
  );

  releaseExecution();
  assert.equal(await processing, true);
  const afterExecution = await fixture.workflows.get(actor, fixture.workflow.id);
  assert.equal(afterExecution.status, "active");
  assert.equal(afterExecution.steps[0]?.execution?.status, "succeeded");
  assert.equal(afterExecution.steps[0]?.status, "in_progress");
  await worker.close();
});


test("successful workflow step can request a separately approved compensation and notify its owner", async () => {
  const fixture = await createDispatchableWorkflowFixture();
  const actorWithScopes: Principal = {
    ...fixture.executionActor,
    scopes: [...fixture.executionActor.scopes, "actions:request", "notifications:read", "notifications:write"]
  };
  let primarySubmissions = 0;
  let compensationSubmissions = 0;
  const primaryExecutor = createWorkflowTestExecutor(async () => {
    primarySubmissions += 1;
    return { accepted: true, bookingReference: "COMPENSATION-BOOKING-1" };
  });
  const compensationExecutor: ActionExecutor = {
    toolName: "carrier_cancel_booking",
    idempotency: {
      strategy: "destination-enforced",
      namespace: "test.workflow-carrier-cancel",
      retentionMs: 48 * 60 * 60 * 1000
    },
    async lookup() { return { state: "not_found" }; },
    async execute(input) {
      compensationSubmissions += 1;
      assert.equal(input.bookingReference, "COMPENSATION-BOOKING-1");
      return { cancelled: true, cancellationReference: "COMPENSATION-CANCEL-1" };
    }
  };
  const gateway = new ExecutionGateway(
    fixture.store,
    fixture.queue,
    [primaryExecutor, compensationExecutor],
    async (job) => fixture.workflows.syncExecutionJob(job, job.status === "running")
  );
  await assert.rejects(
    () => fixture.workflows.createCompensationApproval(actorWithScopes, fixture.workflow.id, "booking", {
      toolName: "carrier_cancel_booking",
      summary: "لغو رزرو حمل",
      reason: "عملیات اصلی هنوز با موفقیت به مقصد نرسیده است.",
      input: { bookingReference: "not-yet-created" }
    }),
    /COMPENSATION_REQUIRES_CONFIRMED_SUCCESSFUL_EXECUTION/
  );

  const primaryApproval = await fixture.workflows.approvalForDispatch(
    fixture.executionActor, fixture.workflow.id, "booking"
  );
  const primaryJob = await gateway.dispatch(
    fixture.executionActor,
    primaryApproval.approvalId,
    { workflowId: fixture.workflow.id, stepId: "booking", purpose: "primary" },
    primaryApproval.retryPolicy
  );
  await fixture.workflows.syncExecutionJob(primaryJob);
  const worker = new AgentJobWorker(fixture.queue, gateway, {
    workerId: "workflow-compensation-worker",
    leaseMs: 10_000,
    pollIntervalMs: 100
  });
  await worker.processOnce();
  const afterPrimary = await fixture.workflows.get(actor, fixture.workflow.id);
  assert.equal(afterPrimary.steps[0]?.execution?.status, "succeeded");
  assert.equal(primarySubmissions, 1);

  const prepared = await fixture.workflows.createCompensationApproval(
    actorWithScopes,
    fixture.workflow.id,
    "booking",
    {
      toolName: "carrier_cancel_booking",
      summary: "درخواست مستقل لغو رزرو حمل",
      reason: "مالک درخواست لغو رزروی را داده که قبلاً با موفقیت ثبت شده است.",
      input: { bookingReference: "COMPENSATION-BOOKING-1" }
    }
  );
  assert.equal(prepared.approval.status, "pending");
  assert.equal(prepared.approval.input.bookingReference, "COMPENSATION-BOOKING-1");
  assert.equal(prepared.approval.context?.type, "workflow_compensation");
  assert.equal(prepared.workflow.steps[0]?.compensationApprovalId, prepared.approval.id);
  assert.equal(compensationSubmissions, 0);
  const persistedPendingApproval = await fixture.store.get<PendingApproval>(
    actor.tenantId, actor.subject, "approval", prepared.approval.id
  );
  assert.equal(persistedPendingApproval?.status, "pending");
  const inboxBeforeDecision = new AgentNotificationService(fixture.store);
  const pendingNotices = await inboxBeforeDecision.list(actorWithScopes, { limit: 50 });
  assert.ok(pendingNotices.notifications.some((item) =>
    item.kind === "workflow.step.compensation_approval_created"
  ));
  await assert.rejects(
    () => fixture.workflows.approvalForCompensationDispatch(
      fixture.executionActor, fixture.workflow.id, "booking"
    ),
    /COMPENSATION_APPROVAL_NOT_GRANTED/
  );

  await fixture.store.put(actor.tenantId, actor.subject, "approval", prepared.approval.id, {
    ...prepared.approval,
    status: "approved",
    decidedAt: new Date().toISOString(),
    decisionBy: actor.subject
  });
  const compDispatch = await fixture.workflows.approvalForCompensationDispatch(
    fixture.executionActor, fixture.workflow.id, "booking"
  );
  const compJob = await gateway.dispatch(
    fixture.executionActor,
    compDispatch.approvalId,
    { workflowId: fixture.workflow.id, stepId: "booking", purpose: "compensation" },
    compDispatch.retryPolicy
  );
  await fixture.workflows.syncExecutionJob(compJob);
  await worker.processOnce();

  const finalWorkflow = await fixture.workflows.get(actor, fixture.workflow.id);
  assert.equal(finalWorkflow.steps[0]?.execution?.status, "succeeded");
  assert.equal(finalWorkflow.steps[0]?.compensationExecution?.status, "succeeded");
  assert.equal(finalWorkflow.steps[0]?.status, "in_progress");
  assert.equal(compensationSubmissions, 1);

  const inbox = new AgentNotificationService(fixture.store);
  const notices = await inbox.list(actorWithScopes, { limit: 50 });
  assert.ok(notices.unreadCount >= 3);
  assert.ok(notices.notifications.some((item) => item.kind === "workflow.step.compensation_approval_created"));
  assert.ok(notices.notifications.some((item) => item.kind === "workflow.step.compensation_execution_succeeded"));

  const unreadCompensationNotice = notices.notifications.find((item) =>
    item.kind === "workflow.step.compensation_approval_created"
  )!;
  await inbox.markRead(actorWithScopes, unreadCompensationNotice.id);
  const afterRead = await inbox.list(actorWithScopes, { limit: 50, unreadOnly: true });
  assert.ok(!afterRead.notifications.some((item) => item.id === unreadCompensationNotice.id));
  await assert.rejects(
    () => inbox.markRead({ ...actorWithScopes, subject: "different-owner" }, unreadCompensationNotice.id),
    /NOTIFICATION_NOT_FOUND/
  );
  await worker.close();
});


test("workflow steps persist bounded retry policy defaults and owner overrides", async () => {
  const store = new MemoryAgentStore();
  const workflows = new WorkflowService(store);
  const defaults = await workflows.create(actor, {
    title: "سیاست پیش‌فرض تلاش مجدد",
    goal: "اعتبارسنجی سیاست پیش‌فرض اجرای مرحله و زمان‌بندی محدود",
    steps: [{
      id: "read",
      title: "دریافت اطلاعات",
      description: "اطلاعات از منبع مجاز بازیابی شود.",
      actionClass: "read_only"
    }]
  });
  assert.deepEqual(defaults.steps[0]?.retryPolicy, {
    maxAttempts: 5,
    initialDelayMs: 1_000,
    maxDelayMs: 300_000
  });

  const custom = await workflows.create(actor, {
    title: "سیاست سفارشی تلاش مجدد",
    goal: "اعتبارسنجی تنظیم تعداد تلاش و فاصله زمانی هر مرحله",
    steps: [{
      id: "read",
      title: "دریافت اطلاعات",
      description: "اطلاعات از منبع مجاز بازیابی شود.",
      actionClass: "read_only",
      retryPolicy: { maxAttempts: 2, initialDelayMs: 500, maxDelayMs: 1_500 }
    }]
  });
  const persisted = await store.get<WorkflowRecord>(
    actor.tenantId, actor.subject, "workflow", custom.id
  );
  assert.deepEqual(persisted?.steps[0]?.retryPolicy, {
    maxAttempts: 2,
    initialDelayMs: 500,
    maxDelayMs: 1_500
  });
  await assert.rejects(() => workflows.create(actor, {
    title: "سیاست نامعتبر",
    goal: "تست رد شدن سقف کمتر از تأخیر اولیه",
    steps: [{
      id: "read",
      title: "دریافت اطلاعات",
      description: "اطلاعات از منبع مجاز بازیابی شود.",
      actionClass: "read_only",
      retryPolicy: { maxAttempts: 2, initialDelayMs: 2_000, maxDelayMs: 1_000 }
    }]
  }));
});
