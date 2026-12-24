import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentAuditEvent, PendingApproval, Principal } from "./types.ts";
import type { AgentStore } from "./store.ts";
import type { AgentJob, AgentJobQueue } from "./jobs.ts";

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

export interface WorkflowStep {
  id: string;
  order: number;
  title: string;
  description: string;
  actionClass: WorkflowActionClass;
  dependsOn: string[];
  requiredInputs: string[];
  status: WorkflowStepStatus;
  createdAt: string;
  updatedAt: string;
  completionNote?: string;
  completionBasis?: "owner_reported";
  approvalId?: string;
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
    requiredInputs: z.array(z.string().trim().min(2).max(180)).max(30).default([])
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

  async list(actor: Principal): Promise<WorkflowRecord[]> {
    if (!actor.scopes.includes("workflow:read")) throw new Error("INSUFFICIENT_SCOPE:workflow:read");
    const records = await this.store.list<WorkflowRecord>(actor.tenantId, actor.subject, "workflow");
    const refreshed: WorkflowRecord[] = [];
    for (const record of records) refreshed.push(await this.reconcileExecutionJobs(actor, record));
    return refreshed;
  }

  async get(actor: Principal, id: string): Promise<WorkflowRecord> {
    if (!actor.scopes.includes("workflow:read")) throw new Error("INSUFFICIENT_SCOPE:workflow:read");
    const workflow = await this.store.get<WorkflowRecord>(actor.tenantId, actor.subject, "workflow", id);
    if (!workflow) throw new Error("WORKFLOW_NOT_FOUND");
    this.assertOwner(actor, workflow);
    return this.reconcileExecutionJobs(actor, workflow);
  }

  private async persistEvent(
    actor: Principal,
    workflow: WorkflowRecord,
    type: string,
    options: { stepId?: string; note?: string | undefined; outcome?: AgentAuditEvent["outcome"] } = {}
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
    const committed = await this.store.compareAndSwapWithAudit(
      workflow.tenantId,
      workflow.ownerId,
      "workflow",
      workflow.id,
      expectedRevision,
      workflow,
      event
    );
    if (!committed) throw new Error("WORKFLOW_REVISION_CONFLICT");
    return workflow;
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
    if (workflow.steps.some((step) => step.execution?.status === "running")) {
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

  async approvalForDispatch(actor: Principal, workflowId: string, stepId: string): Promise<string> {
    if (!actor.scopes.includes("workflow:write")) throw new Error("INSUFFICIENT_SCOPE:workflow:write");
    const workflow = await this.store.get<WorkflowRecord>(
      actor.tenantId, actor.subject, "workflow", workflowId
    );
    if (!workflow) throw new Error("WORKFLOW_NOT_FOUND");
    this.assertOwner(actor, workflow);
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
    return step.approvalId;
  }

  private executionBinding(job: AgentJob): { approvalId: string; workflowId: string; stepId: string } | undefined {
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
        typeof value.stepId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/.test(value.stepId)) {
      throw new Error("WORKFLOW_EXECUTION_BINDING_INVALID");
    }
    return { approvalId: payload.approvalId, workflowId: value.workflowId, stepId: value.stepId };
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
      const step = workflow.steps.find((item) => item.id === binding.stepId);
      if (!step || step.approvalId !== binding.approvalId) {
        throw new Error("WORKFLOW_EXECUTION_BINDING_MISMATCH");
      }
      if (step.execution && step.execution.jobId !== job.id) {
        throw new Error("WORKFLOW_STEP_ALREADY_BOUND_TO_ANOTHER_JOB");
      }
      // The running-state CAS is the execution start fence. A concurrent pause or
      // cancel that wins first prevents the adapter call; a pause after this commit
      // applies to subsequent work, not an already-started external operation.
      if (requireActiveForStart && (workflow.status !== "active" || step.status !== "in_progress")) {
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
      if (!this.isNewerExecutionSnapshot(step.execution, next)) return;

      step.execution = next;
      const systemActor: Principal = {
        subject: "execution-worker",
        tenantId: job.tenantId,
        scopes: [],
        roles: ["system"]
      };
      try {
        await this.persistEvent(systemActor, workflow, "workflow.step.execution_" + job.status, {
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
      if (!step.execution?.jobId) continue;
      const job = await this.jobs.get(actor.tenantId, actor.subject, step.execution.jobId);
      if (job) await this.syncExecutionJob(job);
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
