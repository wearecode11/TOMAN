# TOMAN Agent UI

ChatGPT-style conversational frontend for the TOMAN Agent Platform.

## Runtime integration

The host application must load `/agent-runtime-config.js` before the Vite bundle and inject:

```js
window.TOMAN_AGENT_CONFIG = {
  apiBaseUrl: "https://agent-api.example.com",
  productName: "TOMAN AI"
};

window.TOMAN_AGENT_AUTH = {
  getAccessToken: async () => authSession.getAccessToken()
};
```

The token must be short-lived and scoped for the Agent API. It is not stored in localStorage or sessionStorage. The browser only stores the conversation ID in sessionStorage. The host application owns login, consent, refresh and logout.

## Local development

```sh
cd agent-ui
npm install
npm run dev
```

Provide the runtime config script through the local development host or a proxy. The page remains in a disconnected state and disables sending until the host injects an API URL and token provider.

The UI currently supports text conversation with incremental SSE token rendering, PDF/TXT/Markdown/CSV/JSON attachments, retrieved-source citations, specialist reports, approval-request display, workflow-plan cards with manual activation, and download of private Markdown draft artifacts. Each conversation can reference up to five files; the server enforces its file/context size limits and only extracts selectable PDF text. Scanned PDFs are marked as requiring OCR; DOCX, images, a full artifact editor/version history and external action execution are still outstanding.
