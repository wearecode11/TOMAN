import { createHash } from "node:crypto";
import type { PendingApproval } from "./types.ts";

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + canonical(record[key])).join(",") + "}";
}

export function pendingApprovalDigest(approval: PendingApproval): string {
  return createHash("sha256").update(canonical({
    id: approval.id,
    tenantId: approval.tenantId,
    ownerId: approval.ownerId,
    toolName: approval.toolName,
    risk: approval.risk,
    summary: approval.summary,
    input: approval.input,
    createdAt: approval.createdAt,
    expiresAt: approval.expiresAt,
    context: approval.context ?? null
  })).digest("hex");
}

export function approvalExecutionDigest(approval: PendingApproval): string {
  return createHash("sha256").update(canonical({
    id: approval.id,
    tenantId: approval.tenantId,
    ownerId: approval.ownerId,
    toolName: approval.toolName,
    risk: approval.risk,
    input: approval.input,
    status: approval.status,
    decidedAt: approval.decidedAt ?? null,
    decisionBy: approval.decisionBy ?? null,
    expiresAt: approval.expiresAt,
    context: approval.context ?? null
  })).digest("hex");
}
