import { McpServer } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { getOAuthProtectedResourceMetadataUrl, type OAuthTokenVerifier, type OAuthMetadata } from "@modelcontextprotocol/server";
import { mcpAuthMetadataRouter, requireBearerAuth } from "@modelcontextprotocol/express";
import { z } from "zod";
import type { Express, Request, Response, NextFunction } from "express";
import type { TokenAuthenticator } from "./auth.ts";
import type { LegalKnowledgeService } from "./legal.ts";
import type { Principal } from "./types.ts";
import { ToolRegistry } from "./tools.ts";

function principalFromAuthInfo(value: unknown): Principal | undefined {
  if (!value || typeof value !== "object") return undefined;
  const extra = (value as { extra?: unknown }).extra;
  if (!extra || typeof extra !== "object") return undefined;
  const principal = (extra as { tomanPrincipal?: unknown }).tomanPrincipal;
  if (!principal || typeof principal !== "object") return undefined;
  return principal as Principal;
}

export interface McpMountConfig {
  resourceUrl: string;
  oauthMetadataJson: string;
}

export function mountMcp(
  app: Express,
  authenticator: TokenAuthenticator,
  legal: LegalKnowledgeService,
  tools: ToolRegistry,
  config: McpMountConfig
): boolean {
  if (!config.resourceUrl || !config.oauthMetadataJson) return false;
  const resourceUrl = new URL(config.resourceUrl);
  const oauthMetadata = JSON.parse(config.oauthMetadataJson) as OAuthMetadata;
  if (process.env.NODE_ENV === "production" && (resourceUrl.protocol !== "https:" || !oauthMetadata.issuer.startsWith("https:"))) {
    throw new Error("Production MCP resource and OAuth issuer URLs must use HTTPS");
  }
  if (!oauthMetadata.issuer || !oauthMetadata.authorization_endpoint || !oauthMetadata.token_endpoint) {
    throw new Error("AGENT_OAUTH_METADATA_JSON is incomplete");
  }

  const verifier: OAuthTokenVerifier = {
    async verifyAccessToken(token) {
      const principal = await authenticator.authenticateHeader(`Bearer ${token}`);
      return {
        token,
        clientId: principal.subject,
        scopes: [...principal.scopes],
        expiresAt: Math.floor(Date.now() / 1000) + 60,
        resource: new URL(resourceUrl.href),
        extra: { tomanPrincipal: principal }
      };
    }
  };

  app.use(mcpAuthMetadataRouter({ oauthMetadata, resourceServerUrl: resourceUrl }));
  const authMiddleware = requireBearerAuth({
    verifier,
    expectedResource: resourceUrl,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl)
  });

  function buildServer(actor: Principal): McpServer {
    const server = new McpServer({ name: "toman-agent-platform", version: "0.1.0" });
    server.registerTool(
      "legal_sources_search",
      {
        title: "Search curated legal sources",
        description: "Search TOMAN's tenant legal corpus. Results include source dates, status and URLs.",
        inputSchema: {
          query: z.string().min(2).max(300),
          jurisdiction: z.string().min(2).max(64).default("IR"),
          asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
        }
      },
      async ({ query, jurisdiction, asOf }) => {
        if (!actor.scopes.includes("legal:read")) {
          return { isError: true, content: [{ type: "text", text: "insufficient_scope: legal:read is required" }] };
        }
        const results = await legal.search(actor, query, jurisdiction, asOf ?? new Date().toISOString().slice(0, 10));
        return { content: [{ type: "text", text: JSON.stringify(results) }] };
      }
    );
    server.registerTool(
      "contract_draft_prepare",
      {
        title: "Prepare a non-binding contract draft",
        description: "Create a draft-only artifact. No signature, filing or binding action is performed.",
        inputSchema: {
          title: z.string().min(3).max(200),
          contractType: z.string().min(2).max(100),
          jurisdiction: z.string().min(2).max(100),
          parties: z.array(z.object({ legalName: z.string(), role: z.string() })).min(2).max(10),
          keyTerms: z.record(z.string(), z.string()).optional()
        }
      },
      async (input) => {
        if (!actor.scopes.includes("contracts:draft")) {
          return { isError: true, content: [{ type: "text", text: "insufficient_scope: contracts:draft is required" }] };
        }
        const args = {
          title: input.title,
          contractType: input.contractType,
          jurisdiction: input.jurisdiction,
          parties: input.parties,
          keyTerms: input.keyTerms ?? {}
        };
        const executed = await tools.execute(actor, "contract_draft_prepare", args);
        return { content: [{ type: "text", text: JSON.stringify(executed.result) }] };
      }
    );
    return server;
  }

  app.post(
    "/mcp",
    (awaitBodyParser()),
    authMiddleware,
    async (req: Request & { auth?: unknown }, res: Response, next: NextFunction) => {
      try {
        const principal = principalFromAuthInfo(req.auth);
        if (!principal) {
          res.status(401).json({ error: "invalid_token" });
          return;
        }
        const server = buildServer(principal);
        const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        await server.close();
      } catch (error) {
        next(error);
      }
    }
  );
  return true;
}

import express from "express";
function awaitBodyParser() {
  return express.json({ limit: "256kb" });
}
