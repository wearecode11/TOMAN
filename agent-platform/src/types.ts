export type ToolRisk = "read_only" | "draft_only" | "reversible" | "external" | "binding";

export interface Principal {
  subject: string;
  tenantId: string;
  scopes: readonly string[];
  roles: readonly string[];
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  toolName?: string;
  createdAt: string;
}

export interface ConversationRecord {
  id: string;
  tenantId: string;
  ownerId: string;
  messages: ChatMessage[];
  specialistAgents: string[];
  createdAt: string;
  updatedAt: string;
}

export interface PendingApproval {
  id: string;
  tenantId: string;
  ownerId: string;
  toolName: string;
  risk: "external" | "binding";
  summary: string;
  input: Record<string, unknown>;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  decisionBy?: string;
  decisionReason?: string;
  context?: {
    type: "workflow_compensation";
    workflowId: string;
    stepId: string;
    originalJobId: string;
    originalResultDigest?: string;
    reason: string;
  };
}

export interface LegalSourceRecord {
  id: string;
  tenantId: string;
  jurisdiction: string;
  issuingAuthority: string;
  title: string;
  documentType: "statute" | "regulation" | "circular" | "official_guidance" | "court_material" | "secondary";
  officialIdentifier?: string;
  sourceUrl: string;
  publicationDate: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  status: "active" | "superseded" | "repealed" | "unverified";
  language: string;
  content: string;
  sourceSha256: string;
  retrievedAt: string;
  verifiedBy: string;
}

export interface AgentAuditEvent {
  id: string;
  tenantId: string;
  actorId: string;
  agentId: string;
  eventType: string;
  targetId?: string;
  inputDigest?: string;
  outcome: "success" | "denied" | "pending" | "failure";
  createdAt: string;
}

export interface AgentDefinition {
  id: string;
  name: string;
  description: string;
  scopes: readonly string[];
  systemInstruction: string;
  keywords: readonly string[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  risk: ToolRisk;
  requiredScopes: readonly string[];
  parameters: Record<string, unknown>;
  execute(actor: Principal, input: Record<string, unknown>): Promise<unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ProviderMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

export interface ProviderResult {
  content: string | null;
  toolCalls: ToolCall[];
  finishReason: string | null;
}

export interface AgentArtifactRecord {
  id: string;
  tenantId: string;
  ownerId: string;
  conversationId: string;
  artifactType: string;
  title: string;
  mimeType: string;
  content: string;
  status: "draft_only" | "reviewed" | "final";
  sha256: string;
  createdAt: string;
}

export interface AgentArtifactMetadata {
  id: string;
  artifactType: string;
  title: string;
  mimeType: string;
  status: "draft_only" | "reviewed" | "final";
  sha256: string;
  createdAt: string;
}

export interface AgentAttachmentMetadata {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  extractionStatus: "extracted" | "no_text";
  extractedCharacters: number;
  createdAt: string;
}

export interface AgentChatResult {
  conversationId: string;
  message: string;
  specialistAgents: string[];
  specialistReports: Array<{ agentId: string; name: string; summary: string; status: "completed" | "unavailable" }>;
  toolResults: Array<{ name: string; result: unknown }>;
  pendingApprovals: PendingApproval[];
  requiresHumanReview: boolean;
  citations: Array<{
    sourceId: string;
    title: string;
    issuingAuthority: string;
    jurisdiction: string;
    documentType: string;
    officialIdentifier?: string;
    url: string;
    publicationDate: string;
    effectiveFrom?: string;
    effectiveTo?: string;
    status: string;
    sourceSha256: string;
  }>;
  artifacts: AgentArtifactMetadata[];
  attachments: AgentAttachmentMetadata[];
}
