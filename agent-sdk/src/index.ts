export type AgentRisk = "read_only" | "draft_only" | "reversible" | "external" | "binding";

export interface AgentDefinition {
  id: string;
  name: string;
  description: string;
  available: boolean;
}

export interface AgentCitation {
  sourceId: string;
  title: string;
  url: string;
  publicationDate: string;
  status: string;
}

export interface AgentApproval {
  id: string;
  toolName: string;
  risk: "external" | "binding";
  summary: string;
  input: Record<string, unknown>;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: string;
  expiresAt: string;
}

export interface AgentChatResponse {
  conversationId: string;
  message: string;
  specialistAgents: string[];
  toolResults: Array<{ name: string; result: unknown }>;
  pendingApprovals: AgentApproval[];
  requiresHumanReview: boolean;
  citations: AgentCitation[];
}

export interface LegalSourceSearchResponse {
  query: string;
  jurisdiction: string;
  asOf: string;
  results: Array<{
    sourceId: string;
    title: string;
    issuingAuthority: string;
    jurisdiction: string;
    documentType: string;
    officialIdentifier?: string;
    sourceUrl: string;
    publicationDate: string;
    effectiveFrom?: string;
    effectiveTo?: string;
    status: string;
    sourceSha256: string;
    excerpt: string;
  }>;
  verifiedCoverage: string;
}

export interface TomanAgentClientConfig {
  baseUrl: string;
  getAccessToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}

export class TomanAgentApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
    this.name = "TomanAgentApiError";
  }
}

/** SDK never stores credentials. The host application supplies a short-lived access token per request. */
export class TomanAgentClient {
  private readonly baseUrl: string;
  private readonly getAccessToken: () => Promise<string>;
  private readonly fetchImpl: typeof fetch;

  constructor(config: TomanAgentClientConfig) {
    const url = new URL(config.baseUrl);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
      throw new Error("Agent API must use HTTPS except for local development");
    }
    this.baseUrl = url.toString().replace(/\/$/, "");
    this.getAccessToken = config.getAccessToken;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.getAccessToken();
    if (!token) throw new Error("ACCESS_TOKEN_REQUIRED");
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("accept", "application/json");
    if (init.body) headers.set("content-type", "application/json");
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, headers, cache: "no-store" });
    const body: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      const code = body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error : "AGENT_API_ERROR";
      throw new TomanAgentApiError(response.status, code);
    }
    return body as T;
  }

  async listAgents(): Promise<{ agents: AgentDefinition[] }> {
    return this.request("/v1/agents");
  }

  async chat(input: { message: string; conversationId?: string }): Promise<AgentChatResponse> {
    return this.request("/v1/agent/chat", { method: "POST", body: JSON.stringify(input) });
  }

  async getConversation(id: string): Promise<unknown> {
    return this.request(`/v1/conversations/${encodeURIComponent(id)}`);
  }

  async listApprovals(): Promise<{ approvals: AgentApproval[] }> {
    return this.request("/v1/approvals");
  }

  async approve(id: string): Promise<{ approval: AgentApproval; execution: "not_executed"; nextStep: string }> {
    return this.request(`/v1/approvals/${encodeURIComponent(id)}/approve`, {
      method: "POST", body: JSON.stringify({})
    });
  }

  async reject(id: string, reason?: string): Promise<{ approval: AgentApproval }> {
    return this.request(`/v1/approvals/${encodeURIComponent(id)}/reject`, {
      method: "POST", body: JSON.stringify(reason ? { reason } : {})
    });
  }

  async searchLegalSources(input: { query: string; jurisdiction?: string; asOf?: string }): Promise<LegalSourceSearchResponse> {
    const params = new URLSearchParams({ q: input.query });
    if (input.jurisdiction) params.set("jurisdiction", input.jurisdiction);
    if (input.asOf) params.set("asOf", input.asOf);
    return this.request(`/v1/legal/sources/search?${params.toString()}`);
  }
}
