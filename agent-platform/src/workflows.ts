import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentAuditEvent, PendingApproval, Principal } from "./types.ts";
import type { AgentStore } from "./store.ts";
import type { AgentJob, AgentJobQueue } from "./jobs.ts";
import type { AgentNotification } from "./notifications.ts";

export type WorkflowStatus = "draft" | "active" | "paused" | "completed_reported" | "cancelled";
export type WorkflowStepStatus =
  | "pending"
  | "in_progress"
  | "waiting_for_user"
  | "waiting_for_approval"
  | "blocked"
  | "completed_reported";

export type WorkflowActionClass =
  | "read_only"
  | "draft_only"
  | "requires_human_approval"
  | "external";

export interface WorkflowRetryPolicy {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

export interface WorkflowStep {
  id: string;
  order: number;
  title: string;
  description: string;
  actionClass: WorkflowActionClass;
  dependsOn: string[];
  requiredInputs: string[];
  retryPolicy: WorkflowRetryPolicy;
  status: WorkflowStepStatus;
  createdAt: string;
  updatedAt: string;
  completionNote?: string;
  completionBasis?: "owner_reported";
  approvalId?: string;
  compensationApprovalId?: string;
  compensationExecution?: WorkflowExecutionSnapshot;
  blockedReason?: string;
  execution?: WorkflowExecutionSnapshot;
}

export type WorkflowExecutionStatus = "queued" | "running" | "succeeded" | "failed" | "dead";

export interface WorkflowExecutionSnapshot {
  jobId: string;
  status: WorkflowExecutionStatus;
  attempts: number;
  maxAttempts: number;
  updatedAt: string;
  resultDigest?: string;
  errorCode?: string;
}

export interface WorkflowEvent {
  id: string;
  type: string;
  actorId: string;
  stepId?: string;
  note?: string;
  createdAt: string;
  revision: number;
}

export interface WorkflowRecord {
  id: string;
  tenantId: string;
  ownerId: string;
  conversationId?: string;
  title: string;
  goal: string;
  status: WorkflowStatus;
  revision: number;
  steps: WorkflowStep[];
  history: WorkflowEvent[];
  createdAt: string;
  updatedAt: string;
}

const DEFAULT_WORKFLOW_RETRY_POLICY: WorkflowRetryPolicy = {
  maxAttempts: 5,
  initialDelayMs: 1_000,
  maxDelayMs: 300_000
};

const workflowRetryPolicySchema = z.object({
  maxAttempts: z.number().int().min(1).max(10).default(5),
  initialDelayMs: z.number().int().min(250).max(60_000).default(1_000),
  maxDelayMs: z.number().int().min(1_000).max(300_000).default(300_000)
}).refine((value) => value.maxDelayMs >= value.initialDelayMs, {
  message: "maxDelayMs must be at least initialDelayMs"
}).default({ maxAttempts: 5, initialDelayMs: 1_000, maxDelayMs: 300_000 });

const workflowPlanSchema = z.object({
  title: z.string().trim().min(3).max(180),
  goal: z.string().trim().min(5).max(4_000),
  conversationId: z.string().min(8).max(128).optional(),
  steps: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/),
    title: z.string().trim().min(2).max(180),
    description: z.string().trim().min(5).max(2_000),
    actionClass: z.enum(["read_only", "draft_only", "requires_human_approval", "external"]),
    dependsOn: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/)).max(20).default([]),
    requiredInputs: z.array(z.string().trim().min(2).max(180)).max(30).default([]),
    retryPolicy: workflowRetryPolicySchema
  })).min(1).max(20)
});

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class WorkflowService {
  constructor(
    private readonly store: AgentStore,
    private readonly jobs?: AgentJobQueue
  ) {}

  private async audit(actor: Principal, workflow: WorkflowRecord, eventType: string, outcome: AgentAuditEvent["outcome"] = "success"): Promise<void> {
    await this.store.appendAudit({
      id: randomUUID(),
      tenantId: actor.tenantId,
      actorId: actor.subject,
      agentId: "workflow-engine",
      eventType,
      targetId: workflow.id,
      inputDigest: digest({ workflowId: workflow.id, revision: workflow.revision, status: workflow.status }),
      outcome,
      createdAt: new Date().toISOString()
    });
  }

  private assertOwner(actor: Principal, workflow: WorkflowRecord): void {
    if (workflow.tenantId !== actor.tenantId || workflow.ownerId !== actor.subject) {
      throw new Error("WORKFLOW_NOT_FOUND");
    }
  }

  async create(actor: Principal, input: unknown): Promise<WorkflowRecord> {
    if (!actor.scopes.includes("workflow:create")) throw new Error("INSUFFICIENT_SCOPE:workflow:create");
    const parsed = workflowPlanSchema.parse(input);
    const priorIds = new Set<string>();
    for (const step of parsed.steps) {
      if (priorIds.has(step.id)) throw new Error("DUPLICATE_WORKFLOW_STEP_ID");
      for (const dependency of step.dependsOn) {
        if (!priorIds.has(dependency)) throw new Error("WORKFLOW_DEPENDENCY_MUST_REFERENCE_AN_EARLIER_STEP");
      }
      priorIds.add(step.id);
    }
    const now = new Date().toISOString();
    const workflowId = randomUUID();
    const workflow: WorkflowRecord = {
      id: workflowId,
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      ...(parsed.conversationId ? { conversationId: parsed.conversationId } : {}),
      title: parsed.title,
      goal: parsed.goal,
      status: "draft",
      revision: 1,
      steps: parsed.steps.map((step, index) => ({
        ...step,
        retryPolicy: { ...step.retryPolicy },
        order: index + 1,
        status: "pending",
        createdAt: now,
        updatedAt: now
      })),
      history: [{
        id: randomUUID(),
        type: "workflow.created",
        actorId: actor.subject,
        note: "Draft workflow plan created; no external action was executed.",
        createdAt: now,
        revision: 1
      }],
      createdAt: now,
      updatedAt: now
    };
    await this.store.put(actor.tenantId, actor.subject, "workflow", workflow.id, workflow);
    await this.audit(actor, workflow, "workflow.created", "pending");
    return workflow;
  }

  private normalizeWorkflow(workflow: WorkflowRecord): WorkflowRecord {
    for (const step of workflow.steps) {
      step.retryPolicy ??= { ...DEFAULT_WORKFLOW_RETRY_POLICY };
    }
    return workflow;
  }

  async list(actor: Principal): Promise<WorkflowRecord[]> {
    if (!actor.scopes.includes("workflow:read")) throw new Error("INSUFFICIENT_SCOPE:workflow:read");
    const records = await this.store.list<WorkflowRecord>(actor.tenantId, actor.subject, "workflow");
    const refreshed: WorkflowRecord[] = [];
    for (const record of records) {
      refreshed.push(await this.reconcileExecutionJobs(actor, this.normalizeWorkflow(record)));
    }
    return refreshed;
  }

  async get(actor: Principal, id: string): Promise<WorkflowRecord> {
    if (!actor.scopes.includes("workflow:read")) throw new Error("INSUFFICIENT_SCOPE:workflow:read");
    const workflow = await this.store.get<WorkflowRecord>(actor.tenantId, actor.subject, "workflow", id);
    if (!workflow) throw new Error("WORKFLOW_NOT_FOUND");
    this.assertOwner(actor, workflow);
    return this.reconcileExecutionJobs(actor, this.normalizeWorkflow(workflow));
  }

  private async persistEvent(
    actor: Principal,
    workflow: WorkflowRecord,
    type: string,
    options: {
      stepId?: string;
      note?: string | undefined;
      outcome?: AgentAuditEvent["outcome"];
      linkedRecords?: Array<{ kind: "approval" | "notification"; id: string; value: unknown }>;
      notification?: AgentNotification;
    } = {}
  ): Promise<WorkflowRecord> {
    if (actor.tenantId !== workflow.tenantId) throw new Error("WORKFLOW_NOT_FOUND");
    const expectedRevision = workflow.revision;
    const now = new Date().toISOString();
    workflow.revision = expectedRevision + 1;
    workflow.updatedAt = now;
    workflow.history.push({
      id: randomUUID(),
      type,
      actorId: actor.subject,
      ...(options.stepId ? { stepId: options.stepId } : {}),
      ...(options.note ? { note: options.note } : {}),
      createdAt: now,
      revision: workflow.revision
    });
    if (workflow.history.length > 500) workflow.history.splice(0, workflow.history.length - 500);
    const event: AgentAuditEvent = {
      id: randomUUID(),
      tenantId: actor.tenantId,
      actorId: actor.subject,
      agentId: "workflow-engine",
      eventType: type,
      targetId: workflow.id,
      inputDigest: digest({ workflowId: workflow.id, revision: workflow.revision, status: workflow.status }),
      outcome: options.outcome ?? "success",
      createdAt: now
    };
    // The audit actor may be a system worker; record ownership always remains
    // bound to the workflow's persisted owner, not to the actor writing the event.
    const notification = options.notification ?? this.notificationForEvent(workflow, type, options.stepId, now);
    const linkedRecords = [
      ...(options.linkedRecords ?? []),
      ...(notification ? [{ kind: "notification" as const, id: notification.id, value: notification }] : [])
    ];
    const committed = await this.store.compareAndSwapWithAudit(
      workflow.tenantId,
      workflow.ownerId,
      "workflow",
      workflow.id,
      expectedRevision,
      workflow,
      event,
      { linkedRecords }
    );
    if (!committed) throw new Error("WORKFLOW_REVISION_CONFLICT");
    return workflow;
  }

  private notificationForEvent(
    workflow: WorkflowRecord,
    type: string,
    stepId: string | undefined,
    createdAt: string
  ): AgentNotification | undefined {
    const labels: Record<string, { title: string; message: string }> = {
      "workflow.paused": { title: "گردش‌کار متوقف شد", message: "یک گردش‌کار در TOMAN به‌صورت دستی متوقف شده است." },
      "workflow.cancelled": { title: "گردش‌کار لغو شد", message: "یک گردش‌کار در TOMAN لغو شده است." },
      "workflow.step.waiting_for_user": { title: "اطلاعات لازم است", message: "برای ادامهٔ یک مرحله، اطلاعات تکمیلی مالک لازم است." },
      "workflow.step.waiting_for_approval": { title: "تأیید لازم است", message: "یک مرحلهٔ گردش‌کار منتظر تصمیم انسانی است." },
      "workflow.step.execution_succeeded": { title: "اجرای مرحله انجام شد", message: "آداپتور اجرا موفقیت را گزارش کرده است؛ نتیجه باید توسط مالک بررسی شود." },
      "workflow.step.execution_failed": { title: "اجرای مرحله ناموفق بود", message: "اجرای یک مرحله متوقف شده است؛ وضعیت مقصد را پیش از اقدام مجدد بررسی کنید." },
      "workflow.step.execution_dead": { title: "تلاش‌های اجرا تمام شد", message: "تعداد تلاش‌های مجاز یک مرحله به پایان رسیده است." },
      "workflow.step.compensation_approval_created": { title: "درخواست جبران آمادهٔ بررسی است", message: "یک درخواست جبران مستقل ایجاد شده و هنوز اجرا نشده است." },
      "workflow.step.compensation_execution_succeeded": { title: "عملیات جبران گزارش موفقیت داد", message: "آداپتور جبران موفقیت را گزارش کرده است؛ نتیجهٔ مقصد را بررسی کنید." },
      "workflow.step.compensation_execution_failed": { title: "عملیات جبران ناموفق بود", message: "اجرای عملیات جبران موفق نشد؛ بررسی دستی لازم است." },
      "workflow.step.compensation_execution_dead": { title: "تلاش جبران به پایان رسید", message: "تعداد تلاش‌های مجاز عملیات جبران تمام شده است." }
    };
    const label = labels[type];
    if (!label) return undefined;
    const step = stepId ? workflow.steps.find((item) => item.id === stepId) : undefined;
    return {
      id: randomUUID(),
      tenantId: workflow.tenantId,
      ownerId: workflow.ownerId,
      kind: type,
      title: label.title,
      message: label.message,
      resource: {
        type: "workflow",
        id: workflow.id,
        ...(step ? { stepId: step.id } : {})
      },
      createdAt
    };
  }

  async activate(actor: Principal, id: string): Promise<WorkflowRecord> {
    if (!actor.scopes.includes("workflow:write")) throw new Error("INSUFFICIENT_SCOPE:workflow:write");
    const workflow = await this.get(actor, id);
    if (workflow.status !== "draft" && workflow.status !== "paused") throw new Error("WORKFLOW_CANNOT_BE_ACTIVATED");
    workflow.status = "active";
    return this.persistEvent(actor, workflow, "workflow.activated");
  }

  async pause(actor: Principal, id: string, note?: string): Promise<WorkflowRecord> {
    if (!actor.scopes.includes("workflow:write")) throw new Error("INSUFFICIENT_SCOPE:workflow:write");
    const workflow = await this.get(actor, id);
    if (workflow.status !== "active") throw new Error("WORKFLOW_CANNOT_BE_PAUSED");
    workflow.status = "paused";
    return this.persistEvent(actor, workflow, "workflow.paused", { note });
  }

  async cancel(actor: Principal, id: string, note?: string): Promise<WorkflowRecord> {
    if (!actor.scopes.includes("workflow:write")) throw new Error("INSUFFICIENT_SCOPE:workflow:write");
    const workflow = await this.get(actor, id);
    if (workflow.status === "completed_reported" || workflow.status === "cancelled") {
      throw new Error("WORKFLOW_ALREADY_TERMINAL");
    }
    if (workflow.steps.some((step) =>
      step.execution?.status === "running" || step.compensationExecution?.status === "running"
    )) {
      throw new Error("WORKFLOW_EXECUTION_IN_PROGRESS");
    }
    workflow.status = "cancelled";
    const now = new Date().toISOString();
    for (const step of workflow.steps) {
      if (step.status !== "completed_reported") {
        step.status = "blocked";
        step.blockedReason = "Workflow cancelled by owner";
        step.updatedAt = now;
      }
    }
    return this.persistEvent(actor, workflow, "workflow.cancelled", { note });
  }

  async approvalForDispatch(actor: Principal, workflowId: string, stepId: string): Promise<{
    approvalId: string;
    retryPolicy: WorkflowRetryPolicy;
  }> {
    if (!actor.scopes.includes("workflow:write")) throw new Error("INSUFFICIENT_SCOPE:workflow:write");
    const workflow = await this.store.get<WorkflowRecord>(
      actor.tenantId, actor.subject, "workflow", workflowId
    );
    if (!workflow) throw new Error("WORKFLOW_NOT_FOUND");
    this.assertOwner(actor, workflow);
    this.normalizeWorkflow(workflow);
    if (workflow.status !== "active") throw new Error("WORKFLOW_NOT_ACTIVE");
    const step = workflow.steps.find((item) => item.id === stepId);
    if (!step) throw new Error("WORKFLOW_STEP_NOT_FOUND");
    if (step.status !== "in_progress") throw new Error("WORKFLOW_STEP_NOT_READY_FOR_EXECUTION");
    if (step.actionClass !== "requires_human_approval" && step.actionClass !== "external") {
      throw new Error("WORKFLOW_STEP_DOES_NOT_ALLOW_EXTERNAL_EXECUTION");
    }
    if (!step.approvalId) throw new Error("WORKFLOW_APPROVAL_REFERENCE_MISSING");
    // The approval ID is the queue's idempotency key. A repeat dispatch therefore
    // returns the same Job; it never creates a second external operation.
    return { approvalId: step.approvalId, retryPolicy: { ...step.retryPolicy } };
  }

  async createCompensationApproval(actor: Principal, workflowId: string, stepId: string, input: unknown): Promise<{
    workflow: WorkflowRecord;
    approval: PendingApproval;
  }> {
    if (!actor.scopes.includes("workflow:write")) throw new Error("INSUFFICIENT_SCOPE:workflow:write");
    if (!actor.scopes.includes("actions:request")) throw new Error("INSUFFICIENT_SCOPE:actions:request");
    const request = z.object({
      toolName: z.string().regex(/^[a-zA-Z0-9._:-]{3,100}$/),
      summary: z.string().trim().min(5).max(500),
      reason: z.string().trim().min(5).max(1_000),
      input: z.record(z.string(), z.unknown())
    }).parse(input);
    if (Buffer.byteLength(JSON.stringify(request.input), "utf8") > 16 * 1024) {
      throw new Error("COMPENSATION_INPUT_TOO_LARGE");
    }

    const workflow = await this.store.get<WorkflowRecord>(
      actor.tenantId, actor.subject, "workflow", workflowId
    );
    if (!workflow) throw new Error("WORKFLOW_NOT_FOUND");
    this.assertOwner(actor, workflow);
    this.normalizeWorkflow(workflow);
    if (workflow.status !== "active") throw new Error("WORKFLOW_NOT_ACTIVE");
    const step = workflow.steps.find((item) => item.id === stepId);
    if (!step) throw new Error("WORKFLOW_STEP_NOT_FOUND");
    if (!["in_progress", "completed_reported"].includes(step.status) ||
        step.execution?.status !== "succeeded") {
      throw new Error("COMPENSATION_REQUIRES_CONFIRMED_SUCCESSFUL_EXECUTION");
    }
    if (step.compensationApprovalId || step.compensationExecution) {
      throw new Error("COMPENSATION_ALREADY_REQUESTED");
    }

    const now = new Date();
    const approval: PendingApproval = {
      id: randomUUID(),
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      toolName: request.toolName,
      risk: "external",
      summary: request.summary,
      input: {
        ...request.input
      },
      context: {
        type: "workflow_compensation",
        workflowId,
        stepId,
        originalJobId: step.execution.jobId,
        ...(step.execution.resultDigest ? { originalResultDigest: step.execution.resultDigest } : {}),
        reason: request.reason
      },
      status: "pending",
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 30 * 60_000).toISOString()
    };
    step.compensationApprovalId = approval.id;
    step.updatedAt = now.toISOString();
    await this.persistEvent(actor, workflow, "workflow.step.compensation_approval_created", {
      stepId,
      note: request.reason,
      outcome: "pending",
      linkedRecords: [{ kind: "approval", id: approval.id, value: approval }]
    });
    return { workflow, approval };
  }

  async approvalForCompensationDispatch(actor: Principal, workflowId: string, stepId: string): Promise<{
    approvalId: string;
    retryPolicy: WorkflowRetryPolicy;
  }> {
    if (!actor.scopes.includes("workflow:write")) throw new Error("INSUFFICIENT_SCOPE:workflow:write");
    const workflow = await this.store.get<WorkflowRecord>(
      actor.tenantId, actor.subject, "workflow", workflowId
    );
    if (!workflow) throw new Error("WORKFLOW_NOT_FOUND");
    this.assertOwner(actor, workflow);
    this.normalizeWorkflow(workflow);
    if (workflow.status !== "active") throw new Error("WORKFLOW_NOT_ACTIVE");
    const step = workflow.steps.find((item) => item.id === stepId);
    if (!step) throw new Error("WORKFLOW_STEP_NOT_FOUND");
    if (!["in_progress", "completed_reported"].includes(step.status) ||
        step.execution?.status !== "succeeded") {
      throw new Error("COMPENSATION_REQUIRES_CONFIRMED_SUCCESSFUL_EXECUTION");
    }
    if (!step.compensationApprovalId) throw new Error("COMPENSATION_APPROVAL_NOT_FOUND");
    const approval = await this.store.get<PendingApproval>(
      actor.tenantId, actor.subject, "approval", step.compensationApprovalId
    );
    if (!approval || approval.status !== "approved" || !approval.decidedAt ||
        Date.parse(approval.expiresAt) <= Date.now() ||
        approval.context?.type !== "workflow_compensation" ||
        approval.context.workflowId !== workflowId || approval.context.stepId !== stepId ||
        approval.context.originalJobId !== step.execution.jobId ||
        approval.context.originalResultDigest !== step.execution.resultDigest) {
      throw new Error("COMPENSATION_APPROVAL_NOT_GRANTED");
    }
    return { approvalId: approval.id, retryPolicy: { ...step.retryPolicy } };
  }

  private executionBinding(job: AgentJob): {
    approvalId: string; workflowId: string; stepId: string; purpose: "primary" | "compensation";
  } | undefined {
    if (job.jobType !== "approved_action" || !job.payload || typeof job.payload !== "object") return undefined;
    const payload = job.payload as Record<string, unknown>;
    if (!Object.hasOwn(payload, "workflowBinding")) return undefined;
    const binding = payload.workflowBinding;
    if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
      throw new Error("WORKFLOW_EXECUTION_BINDING_INVALID");
    }
    const value = binding as Record<string, unknown>;
    if (typeof payload.approvalId !== "string" ||
        typeof value.workflowId !== "string" || !/^[0-9a-f-]{36}$/i.test(value.workflowId) ||
        typeof value.stepId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/.test(value.stepId) ||
        (value.purpose !== undefined && value.purpose !== "primary" && value.purpose !== "compensation")) {
      throw new Error("WORKFLOW_EXECUTION_BINDING_INVALID");
    }
    return {
      approvalId: payload.approvalId,
      workflowId: value.workflowId,
      stepId: value.stepId,
      purpose: value.purpose === "compensation" ? "compensation" : "primary"
    };
  }

  async syncExecutionJob(job: AgentJob, requireActiveForStart = false): Promise<void> {
    const binding = this.executionBinding(job);
    if (!binding) return;
    if (job.tenantId.length === 0 || job.ownerId.length === 0) throw new Error("WORKFLOW_EXECUTION_OWNER_REQUIRED");

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const workflow = await this.store.get<WorkflowRecord>(
        job.tenantId, job.ownerId, "workflow", binding.workflowId
      );
      if (!workflow) throw new Error("WORKFLOW_NOT_FOUND");
      this.assertOwner({ subject: job.ownerId, tenantId: job.tenantId, scopes: [], roles: [] }, workflow);
      this.normalizeWorkflow(workflow);
      const step = workflow.steps.find((item) => item.id === binding.stepId);
      const isCompensation = binding.purpose === "compensation";
      const linkedApprovalId = isCompensation ? step?.compensationApprovalId : step?.approvalId;
      if (!step || linkedApprovalId !== binding.approvalId) {
        throw new Error("WORKFLOW_EXECUTION_BINDING_MISMATCH");
      }
      const currentExecution = isCompensation ? step.compensationExecution : step.execution;
      if (currentExecution && currentExecution.jobId !== job.id) {
        throw new Error("WORKFLOW_STEP_ALREADY_BOUND_TO_ANOTHER_JOB");
      }
      if (isCompensation && step.execution?.status !== "succeeded") {
        throw new Error("COMPENSATION_REQUIRES_CONFIRMED_SUCCESSFUL_EXECUTION");
      }
      // The running-state CAS is the execution start fence. A concurrent pause or
      // cancel that wins first prevents the adapter call; a pause after this commit
      // applies to subsequent work, not an already-started external operation.
      const stepMayStart = isCompensation
        ? ["in_progress", "completed_reported"].includes(step.status)
        : step.status === "in_progress";
      if (requireActiveForStart && (workflow.status !== "active" || !stepMayStart)) {
        throw new Error("WORKFLOW_NOT_ACTIVE_FOR_EXECUTION");
      }

      const next: WorkflowExecutionSnapshot = {
        jobId: job.id,
        status: job.status,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        updatedAt: job.updatedAt
      };
      if (job.result !== undefined) next.resultDigest = digest(job.result);
      if (job.errorCode) next.errorCode = job.errorCode;
      if (!this.isNewerExecutionSnapshot(currentExecution, next)) return;

      if (isCompensation) step.compensationExecution = next;
      else step.execution = next;
      const systemActor: Principal = {
        subject: "execution-worker",
        tenantId: job.tenantId,
        scopes: [],
        roles: ["system"]
      };
      try {
        const eventPrefix = isCompensation
          ? "workflow.step.compensation_execution_"
          : "workflow.step.execution_";
        await this.persistEvent(systemActor, workflow, eventPrefix + job.status, {
          stepId: step.id,
          note: job.errorCode ? "Execution status: " + job.errorCode : undefined,
          outcome: job.status === "failed" || job.status === "dead" ? "failure" :
            job.status === "queued" ? "pending" : "success"
        });
        return;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "WORKFLOW_REVISION_CONFLICT") throw error;
      }
    }
    throw new Error("WORKFLOW_REVISION_CONFLICT");
  }

  private isNewerExecutionSnapshot(
    current: WorkflowExecutionSnapshot | undefined,
    next: WorkflowExecutionSnapshot
  ): boolean {
    if (!current) return true;
    if (next.jobId !== current.jobId) throw new Error("WORKFLOW_STEP_ALREADY_BOUND_TO_ANOTHER_JOB");
    if (next.attempts < current.attempts) return false;
    if (next.attempts > current.attempts) return true;

    const terminal = (status: WorkflowExecutionStatus): boolean =>
      status === "succeeded" || status === "failed" || status === "dead";
    if (terminal(current.status)) return next.status === current.status && next.updatedAt > current.updatedAt;
    if (next.status === current.status) return next.updatedAt > current.updatedAt;
    if (current.status === "running" && next.status === "queued") {
      return Boolean(next.errorCode) && next.updatedAt >= current.updatedAt;
    }
    if (current.status === "queued" && next.status === "running") return true;
    if (next.status === "succeeded" || next.status === "failed" || next.status === "dead") return true;
    return false;
  }

  private async reconcileExecutionJobs(actor: Principal, workflow: WorkflowRecord): Promise<WorkflowRecord> {
    if (!this.jobs) return workflow;
    for (const step of workflow.steps) {
      for (const snapshot of [step.execution, step.compensationExecution]) {
        if (!snapshot?.jobId) continue;
        const job = await this.jobs.get(actor.tenantId, actor.subject, snapshot.jobId);
        if (job) await this.syncExecutionJob(job);
      }
    }
    return (await this.store.get<WorkflowRecord>(
      actor.tenantId, actor.subject, "workflow", workflow.id
    )) ?? workflow;
  }

  async updateStep(
    actor: Principal,
    workflowId: string,
    stepId: string,
    input: unknown
  ): Promise<WorkflowRecord> {
    if (!actor.scopes.includes("workflow:write")) throw new Error("INSUFFICIENT_SCOPE:workflow:write");
    const request = z.object({
      status: z.enum(["in_progress", "waiting_for_user", "waiting_for_approval", "blocked", "completed_reported"]),
      note: z.string().trim().min(3).max(2_000).optional(),
      approvalId: z.string().uuid().optional()
    }).parse(input);
    const workflow = await this.get(actor, workflowId);
    if (workflow.status !== "active") throw new Error("WORKFLOW_NOT_ACTIVE");
    const step = workflow.steps.find((item) => item.id === stepId);
    if (!step) throw new Error("WORKFLOW_STEP_NOT_FOUND");

    if (["in_progress", "waiting_for_user", "waiting_for_approval"].includes(request.status)) {
      if (step.status === "pending") {
        const incomplete = step.dependsOn.filter((id) =>
          workflow.steps.find((candidate) => candidate.id === id)?.status !== "completed_reported"
        );
        if (incomplete.length) throw new Error("WORKFLOW_DEPENDENCIES_NOT_COMPLETED:" + incomplete.join(","));
      }
    }

    if (request.status === "in_progress") {
      if (step.status === "waiting_for_approval") {
        if (!step.approvalId) throw new Error("WORKFLOW_APPROVAL_REFERENCE_MISSING");
        const approval = await this.store.get<PendingApproval>(
          actor.tenantId,
          actor.subject,
          "approval",
          step.approvalId
        );
        if (!approval || approval.status !== "approved" || Date.parse(approval.expiresAt) <= Date.now()) {
          throw new Error("WORKFLOW_APPROVAL_NOT_GRANTED");
        }
      } else if (!["pending", "waiting_for_user", "blocked"].includes(step.status)) {
        throw new Error("WORKFLOW_STEP_CANNOT_START");
      }
      delete step.blockedReason;
    } else if (request.status === "completed_reported") {
      if (!["in_progress", "waiting_for_user"].includes(step.status)) {
        throw new Error("WORKFLOW_STEP_CANNOT_BE_REPORTED_COMPLETE");
      }
      if (!request.note) throw new Error("COMPLETION_NOTE_REQUIRED");
      if (step.execution && step.execution.status !== "succeeded") {
        throw new Error("WORKFLOW_EXECUTION_NOT_SUCCESSFUL");
      }
      step.completionNote = request.note;
      step.completionBasis = "owner_reported";
    } else if (request.status === "waiting_for_approval") {
      if (!["in_progress", "pending"].includes(step.status)) throw new Error("WORKFLOW_STEP_CANNOT_WAIT_FOR_APPROVAL");
      if (step.execution) throw new Error("WORKFLOW_EXECUTION_ALREADY_ATTACHED");
      if (step.actionClass !== "requires_human_approval" && step.actionClass !== "external") {
        throw new Error("APPROVAL_NOT_REQUIRED_FOR_STEP");
      }
      if (!request.note) throw new Error("APPROVAL_CONTEXT_REQUIRED");
      if (!request.approvalId) throw new Error("APPROVAL_REFERENCE_REQUIRED");
      const approval = await this.store.get<PendingApproval>(
        actor.tenantId,
        actor.subject,
        "approval",
        request.approvalId
      );
      if (!approval || !["pending", "approved"].includes(approval.status) || Date.parse(approval.expiresAt) <= Date.now()) {
        throw new Error("WORKFLOW_APPROVAL_NOT_FOUND_OR_EXPIRED");
      }
      step.approvalId = request.approvalId;
    } else if (request.status === "waiting_for_user") {
      if (!["in_progress", "pending"].includes(step.status)) throw new Error("WORKFLOW_STEP_CANNOT_WAIT_FOR_USER");
      if (step.execution && ["queued", "running"].includes(step.execution.status)) {
        throw new Error("WORKFLOW_EXECUTION_IN_PROGRESS");
      }
      if (!request.note) throw new Error("MISSING_INPUT_DESCRIPTION_REQUIRED");
    } else if (request.status === "blocked") {
      if (step.status === "completed_reported") throw new Error("COMPLETED_STEP_CANNOT_BE_BLOCKED");
      if (step.execution && ["queued", "running"].includes(step.execution.status)) {
        throw new Error("WORKFLOW_EXECUTION_IN_PROGRESS");
      }
      if (!request.note) throw new Error("BLOCK_REASON_REQUIRED");
      step.blockedReason = request.note;
    }

    step.status = request.status;
    step.updatedAt = new Date().toISOString();
    if (workflow.steps.every((item) => item.status === "completed_reported")) {
      workflow.status = "completed_reported";
    }
    return this.persistEvent(actor, workflow, "workflow.step." + request.status, {
      stepId,
      note: request.note,
      outcome: request.status === "blocked" ? "failure" : request.status === "waiting_for_approval" ? "pending" : "success"
    });
  }
}
