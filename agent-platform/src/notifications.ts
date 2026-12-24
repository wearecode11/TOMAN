import { randomUUID } from "node:crypto";
import type { Principal } from "./types.ts";
import type { AgentStore } from "./store.ts";

export interface AgentNotification {
  id: string;
  tenantId: string;
  ownerId: string;
  kind: string;
  title: string;
  message: string;
  resource: { type: "workflow"; id: string; stepId?: string };
  createdAt: string;
  readAt?: string;
}

export interface AgentNotificationList {
  notifications: AgentNotification[];
  unreadCount: number;
}

export class AgentNotificationService {
  constructor(private readonly store: AgentStore) {}

  async list(
    actor: Principal,
    options: { limit?: number; unreadOnly?: boolean } = {}
  ): Promise<AgentNotificationList> {
    if (!actor.scopes.includes("notifications:read")) {
      throw new Error("INSUFFICIENT_SCOPE:notifications:read");
    }
    const limit = options.limit ?? 30;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("INVALID_NOTIFICATION_LIMIT");
    }
    const records = await this.store.list<AgentNotification>(
      actor.tenantId, actor.subject, "notification"
    );
    records.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const unreadCount = records.reduce((total, item) => total + (item.readAt ? 0 : 1), 0);
    return {
      notifications: records.filter((item) => !options.unreadOnly || !item.readAt).slice(0, limit),
      unreadCount
    };
  }

  async markRead(actor: Principal, id: string): Promise<AgentNotification> {
    if (!actor.scopes.includes("notifications:write")) {
      throw new Error("INSUFFICIENT_SCOPE:notifications:write");
    }
    const notification = await this.store.get<AgentNotification>(
      actor.tenantId, actor.subject, "notification", id
    );
    if (!notification || notification.tenantId !== actor.tenantId || notification.ownerId !== actor.subject) {
      throw new Error("NOTIFICATION_NOT_FOUND");
    }
    if (!notification.readAt) {
      notification.readAt = new Date().toISOString();
      await this.store.put(actor.tenantId, actor.subject, "notification", id, notification);
      await this.store.appendAudit({
        id: randomUUID(),
        tenantId: actor.tenantId,
        actorId: actor.subject,
        agentId: "notification-inbox",
        eventType: "notification.read",
        targetId: id,
        outcome: "success",
        createdAt: notification.readAt
      });
    }
    return notification;
  }
}
