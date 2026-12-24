# @toman/agent-sdk

Typed TypeScript client for the TOMAN Agent Platform REST API.

## Authentication

The host application must supply a fresh, audience-scoped access token through `getAccessToken`. The SDK does not persist API keys, OAuth tokens, wallet keys or browser secrets.

## Example

```ts
import { TomanAgentClient } from "@toman/agent-sdk";

const client = new TomanAgentClient({
  baseUrl: "https://agent-api.example.com",
  getAccessToken: async () => authSession.getAccessToken()
});

const result = await client.chat({ message: "پیش‌نویس قرارداد حمل تهیه کن" });
console.log(result.message, result.citations);

// Stream text deltas, then receive the final structured response.
for await (const event of client.chatStream({ message: "شرایط قرارداد را بررسی کن" })) {
  if (event.type === "delta") renderAssistantText(event.text);
  if (event.type === "complete") renderChatMetadata(event.response);
}
```

The SDK `chatStream()` method consumes `/v1/agent/chat/stream` and yields typed `delta` and `complete` events. Pass an optional `AbortSignal` as the second argument to cancel a request. The final `complete` event contains the same structured result shape as `chat()`.

Approving an action changes the approval record only. It does not itself execute a bank, government, carrier or blockchain action. Those systems require a separate authorized executor and transaction-specific signature.

The `chat()` response includes artifact metadata for generated drafts. Retrieve the private artifact body with `getArtifact(id)`; the API enforces the `artifacts:read` scope and tenant/user ownership. Draft artifacts are not official filings or signed contracts.

## Document attachments

Use `uploadAttachment({ conversationId, fileName, mimeType, bytes })` to upload a supported PDF, TXT, Markdown, CSV or JSON file. Pass the returned attachment ID in `chat({ message, conversationId, attachmentIds })`. The API binds each attachment to the authenticated user and conversation and extracts a bounded text representation. Scanned PDFs may have no extractable text; DOCX, image OCR and spreadsheet formats are not included in this initial release.

## MCP and A2A integrations

The SDK exposes:
- `listRemoteMcpIntegrations()` and `listRemoteMcpTools(integrationId)`;
- `callRemoteMcpReadOnlyTool({ integrationId, toolName, arguments })`;
- `listRemoteA2AAgents()`;
- `delegateToRemoteAgent({ integrationId, task, confirmExternalDataSharing: true, skillId? })`.

Remote MCP calls are restricted by the server to allowlisted tools that explicitly declare `readOnlyHint=true` and do not declare `destructiveHint=true`. MCP output is untrusted external content.

A2A delegation requires the dedicated `a2a:delegate` scope and explicit `confirmExternalDataSharing: true` on each request. The complete task text is sent to the configured external agent. Its response is untrusted content, not authority to execute a TOMAN action. Remote agent endpoints and credentials are configured by the tenant administrator, not by ordinary browser clients.
