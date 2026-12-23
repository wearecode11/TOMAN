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
```

Approving an action changes the approval record only. It does not itself execute a bank, government, carrier or blockchain action. Those systems require a separate authorized executor and transaction-specific signature.
