import "./style.css";

type AgentCitation = {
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
};
type AgentArtifactMetadata = {
  id: string;
  artifactType: string;
  title: string;
  mimeType: string;
  status: "draft_only" | "reviewed" | "final";
  sha256: string;
  createdAt: string;
};
type AgentApproval = {
  id: string;
  toolName: string;
  risk: "external" | "binding";
  summary: string;
  status: "pending" | "approved" | "rejected" | "expired";
  expiresAt: string;
};
type AgentAttachmentMetadata = {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  extractionStatus: "extracted" | "no_text";
  extractedCharacters: number;
  createdAt: string;
};
type SpecialistReport = {
  agentId: string;
  name: string;
  summary: string;
  status: "completed" | "unavailable";
};
type AgentNotification = {
  id: string;
  kind: string;
  title: string;
  message: string;
  resource: { type: "workflow"; id: string; stepId?: string };
  createdAt: string;
  readAt?: string;
};
type AgentNotificationList = { notifications: AgentNotification[]; unreadCount: number };
type RemoteA2AAgent = {
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  allowedSkills: string[];
  mandateAcceptanceConfigured: boolean;
  mandateAcceptanceRequired: boolean;
  agentCardVerificationConfigured: boolean;
  agentCardSignatureRequired: boolean;
};
type RemoteA2AMandate = {
  purpose: string;
  dataClasses: Array<"public" | "business_confidential" | "personal_data">;
  allowedOutputs: Array<"analysis" | "draft" | "structured_data" | "status_updates">;
  expiresAt: string;
  maxOutputCharacters: number;
  nonDelegableActions: string[];
};
type RemoteA2ATask = {
  id: string;
  tenantId: string;
  ownerId: string;
  integrationId: string;
  remoteAgentName: string;
  remoteTaskId: string;
  remoteContextId: string;
  resourceType: "task" | "message";
  state: string;
  stateCategory: "submitted" | "working" | "input_required" | "completed" | "canceled" | "failed" | "rejected" | "unknown" | "message";
  mandate?: RemoteA2AMandate;
  mandateDigest?: string;
  mandateStatus?: "owner_signed" | "owner_confirmed_local_policy" | "expired" | "revoked";
  mandateSignature?: {
    algorithm: "ECDSA-P256-SHA256";
    keyId: string;
    nonce: string;
    signature: string;
    signedAt: string;
    signedPayloadDigest: string;
  };
  counterpartyAcceptanceRequired?: boolean;
  counterpartyAcceptanceStatus?: "accepted" | "rejected" | "not_configured" | "missing" | "invalid";
  counterpartyAcceptance?: {
    algorithm: "ECDSA-P256-SHA256";
    keyId: string;
    signature: string;
    decision: "accept" | "reject";
    decidedAt: string;
    signedPayloadDigest: string;
  };
  counterpartyAcceptanceChallenge?: { nonce: string; issuedAt: string; expiresAt: string };
  agentCardVerification?: {
    algorithm: "A2A-JWS";
    keyId: string;
    endpoint: string;
    signedPayloadDigest: string;
    verifiedAt: string;
  };
  mandateRevocation?: {
    algorithm: "ECDSA-P256-SHA256";
    keyId: string;
    signature: string;
    revokedAt: string;
    signedPayloadDigest: string;
  };
  revokedAt?: string;
  outputText: string[];
  trust: "untrusted_external_agent_content";
  sharingConsent: "explicitly_confirmed";
  pushNotifications: "configured" | "unsupported" | "not_configured" | "failed" | "revoked";
  callbackConfigured?: boolean;
  callbackCredentialVersion?: number;
  callbackCredentialStatus?: "active" | "revoked";
  callbackCredentialRotatedAt?: string;
  remoteEventTimestamp?: string;
  lastCallbackAt?: string;
  createdAt: string;
  updatedAt: string;
  lastSyncedAt?: string;
};
type RemoteA2ATaskList = { tasks: RemoteA2ATask[] };
type CompensationWorkflowStep = {
  id: string;
  title: string;
  status: string;
  actionClass: string;
  approvalId?: string;
  compensationApprovalId?: string;
  execution?: { status: string; resultDigest?: string };
  compensationExecution?: { status: string; errorCode?: string };
};

type AgentChatResponse = {
  conversationId: string;
  message: string;
  specialistAgents: string[];
  specialistReports: SpecialistReport[];
  toolResults: Array<{ name: string; result: unknown }>;
  pendingApprovals: AgentApproval[];
  requiresHumanReview: boolean;
  citations: AgentCitation[];
  artifacts: AgentArtifactMetadata[];
  attachments: AgentAttachmentMetadata[];
};

const apiBaseUrl = (window.TOMAN_AGENT_CONFIG?.apiBaseUrl ?? "").replace(/\/$/, "");
const productName = window.TOMAN_AGENT_CONFIG?.productName ?? "TOMAN AI";
const auth = window.TOMAN_AGENT_AUTH;
const storageKey = "toman-agent-conversation";
let conversationId = sessionStorage.getItem(storageKey) ?? "";
let busy = false;
let selectedAttachments: AgentAttachmentMetadata[] = [];


const specialistLabels: Record<string, string> = {
  "legal-research": "پژوهش حقوقی",
  "contract-drafting": "تنظیم قرارداد",
  "tax-accounting": "مالیات و حسابداری",
  "commerce-logistics": "تجارت و لجستیک",
  "dispute-support": "آماده‌سازی اختلاف",
  "administrative-workflow": "امور اداری و بانکی"
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const root = document.querySelector<HTMLDivElement>("#app");
if (!root) throw new Error("App root not found");

const shell = element("div", "shell");
const sidebar = element("aside", "sidebar");
const brand = element("div", "brand");
const brandMark = element("div", "brand-mark", "T");
const brandText = element("div", "brand-text");
brandText.append(element("strong", "", productName), element("small", "", "دستیار هوشمند اکوسیستم"));
brand.append(brandMark, brandText);

const newChat = element("button", "new-chat", "+ گفت‌وگوی جدید");
newChat.type = "button";
const sideSection = element("div", "side-section");
sideSection.append(element("div", "side-label", "حوزه‌های تخصصی"));
const skills = element("div", "skill-list");
[
  ["scale", "پژوهش حقوقی و قوانین"],
  ["file", "تنظیم و بررسی قرارداد"],
  ["calculator", "مالیات و حسابداری"],
  ["truck", "تجارت و لجستیک"],
  ["landmark", "امور اداری و بانکی"],
  ["shield", "آماده‌سازی پرونده اختلاف"]
].forEach(([icon, label]) => {
  const item = element("div", "skill-item");
  item.append(element("span", "skill-icon", icon === "scale" ? "§" : icon === "file" ? "▤" : icon === "calculator" ? "∑" : icon === "truck" ? "⇢" : icon === "landmark" ? "⌂" : "◇"));
  item.append(element("span", "", label));
  skills.append(item);
});
sideSection.append(skills);
const sidebarFoot = element("div", "sidebar-foot");
sidebarFoot.append(element("span", "secure-dot"), element("span", "", "اتصال امن · سطح دسترسی کاربر"));
sidebar.append(brand, newChat, sideSection, sidebarFoot);

const main = element("main", "main");
const topbar = element("header", "topbar");
const mobileBrand = element("div", "mobile-brand", productName);
const modelPill = element("div", "model-pill");
modelPill.append(element("span", "status-dot"), element("span", "", "دستیار چندعاملی"));
const topRight = element("div", "top-right", "محیط کاری امن");
const notificationButton = element("button", "notification-button", "اعلان‌ها (0)");
notificationButton.type = "button";
notificationButton.setAttribute("aria-expanded", "false");
const notificationPanel = element("section", "notification-panel");
notificationPanel.hidden = true;
const notificationPanelHeader = element("div", "notification-panel-header");
notificationPanelHeader.append(
  element("strong", "", "صندوق اعلان‌ها"),
  element("span", "notification-unread-count", "خوانده‌نشده: 0")
);
const notificationList = element("div", "notification-list");
notificationPanel.append(notificationPanelHeader, notificationList);

const remoteTasksButton = element("button", "notification-button", "ایجنت‌های همکار");
remoteTasksButton.type = "button";
remoteTasksButton.setAttribute("aria-expanded", "false");
const remoteTasksPanel = element("section", "remote-a2a-panel");
remoteTasksPanel.hidden = true;
const remoteTasksHeader = element("div", "notification-panel-header");
remoteTasksHeader.append(
  element("strong", "", "واگذاری به ایجنت‌های همکار"),
  element("small", "notification-date", "وضعیت از مقصد راه دور دریافت می‌شود")
);
const remoteTasksList = element("div", "remote-a2a-list");
const remoteOwnerKeyButton = element("button", "notification-action", "راه‌اندازی کلید امضای مالک");
remoteOwnerKeyButton.type = "button";
remoteOwnerKeyButton.hidden = true;
const remoteRotateOwnerKeyButton = element("button", "notification-action", "چرخش کلید امضای مالک");
remoteRotateOwnerKeyButton.type = "button";
remoteRotateOwnerKeyButton.hidden = true;
remoteRotateOwnerKeyButton.disabled = true;
const remoteTaskCreateButton = element("button", "notification-action", "واگذاری وظیفه جدید");
remoteTaskCreateButton.type = "button";
remoteTaskCreateButton.hidden = true;
remoteTaskCreateButton.disabled = true;
const remoteTaskCreateForm = element("section", "remote-a2a-create-form");
remoteTaskCreateForm.hidden = true;
remoteTasksPanel.append(remoteTasksHeader, remoteOwnerKeyButton, remoteRotateOwnerKeyButton, remoteTaskCreateButton, remoteTaskCreateForm, remoteTasksList);
topbar.append(mobileBrand, modelPill, remoteTasksButton, notificationButton, topRight);

const content = element("div", "content");
const welcome = element("section", "welcome");
const welcomeEyebrow = element("div", "eyebrow");
welcomeEyebrow.append(element("span", "eyebrow-dot"), element("span", "", "TOMAN AGENT PLATFORM"));
welcome.append(welcomeEyebrow);
welcome.append(element("h1", "", "امروز چه کاری را پیش ببریم؟"));
welcome.append(element("p", "welcome-copy", "از پژوهش حقوقی و تنظیم قرارداد تا مدیریت تجارت، لجستیک و پیگیری تعهدات؛ درخواستت را بنویس تا مسیر انجام آن را طراحی کنیم."));
const suggestionGrid = element("div", "suggestion-grid");
const suggestions: ReadonlyArray<readonly [string, string, string]> = [
  ["تنظیم قرارداد", "پیش‌نویس قرارداد خدمات یا حمل تهیه کن.", "یک پیش‌نویس قرارداد حمل جاده‌ای برای بررسی آماده کن."],
  ["پژوهش حقوقی", "قانون و مقررات مرتبط را با منبع بررسی کن.", "منابع ثبت‌شده درباره اعتبار امضای الکترونیکی را پیدا کن."],
  ["مدیریت لجستیک", "مراحل حمل و رهگیری یک محموله را طراحی کن.", "برای یک محموله بین‌شهری، چک‌لیست حمل و تحویل بساز."],
  ["تحلیل اختلاف", "مدارک و تعهدات را برای داور انسانی مرتب کن.", "برای این اختلاف، جدول زمانی تعهدات و مدارک لازم را تهیه کن."]
];
suggestions.forEach(([title, description, prompt]) => {
  const card = element("button", "suggestion-card");
  card.type = "button";
  card.append(element("strong", "", title), element("span", "", description));
  card.addEventListener("click", () => { input.value = prompt; sendMessage(); });
  suggestionGrid.append(card);
});
welcome.append(suggestionGrid);

const transcript = element("section", "transcript");
transcript.setAttribute("aria-live", "polite");
transcript.hidden = true;

const composerArea = element("section", "composer-area");
const composer = element("form", "composer");
const input = element("textarea", "composer-input");
input.rows = 1;
input.maxLength = 12_000;
input.placeholder = "درخواستت را بنویس… مثلاً: قرارداد را بررسی کن و مراحل بعدی را مشخص کن.";
input.setAttribute("aria-label", "پیام شما به دستیار TOMAN");
const attachmentPanel = element("div", "attachment-panel");
attachmentPanel.hidden = true;
const attachmentPicker = element("input", "attachment-picker");
attachmentPicker.type = "file";
attachmentPicker.multiple = true;
attachmentPicker.accept = ".pdf,.txt,.md,.csv,.json,application/pdf,text/plain,text/markdown,text/csv,application/json";
attachmentPicker.setAttribute("aria-label", "انتخاب فایل برای پیوست");
attachmentPicker.hidden = true;
const attachmentButton = element("button", "attachment-button", "＋ پیوست فایل");
attachmentButton.type = "button";
attachmentButton.addEventListener("click", () => attachmentPicker.click());
const composerBottom = element("div", "composer-bottom");
const composerActions = element("div", "composer-actions");
const composerHint = element("span", "composer-hint", "Enter برای ارسال · Shift + Enter برای خط جدید");
const send = element("button", "send-button", "↑");
send.type = "submit";
send.setAttribute("aria-label", "ارسال پیام");
composerActions.append(attachmentButton, composerHint);
composerBottom.append(composerActions, send);
composer.append(attachmentPicker, attachmentPanel, input, composerBottom);
const composerNote = element("div", "composer-note", "اقدامات بیرونی و الزام‌آور پیش از اجرا به تأیید و اختیار قانونی نیاز دارند.");
composerArea.append(composer, composerNote);

const connectionWarning = element("div", "connection-warning");
connectionWarning.hidden = true;

content.append(notificationPanel, remoteTasksPanel, welcome, transcript);
main.append(topbar, content, connectionWarning, composerArea);
shell.append(sidebar, main);
root.replaceChildren(shell);

function appendMessage(role: "user" | "assistant", message: string, citations: AgentCitation[] = [], agents: string[] = []): void {
  const row = element("div", `message-row ${role}`);
  const avatar = element("div", `message-avatar ${role}`, role === "user" ? "ش" : "T");
  const body = element("div", "message-body");
  const meta = element("div", "message-meta", role === "user" ? "شما" : productName);
  body.append(meta);
  const bubble = element("div", "message-text");
  message.split("\n").forEach((line, index) => {
    if (index > 0) bubble.append(document.createElement("br"));
    bubble.append(document.createTextNode(line));
  });
  body.append(bubble);

  if (agents.length) {
    const chips = element("div", "agent-chips");
    agents.forEach((id) => chips.append(element("span", "agent-chip", specialistLabels[id] ?? id)));
    body.append(chips);
  }
  if (citations.length) {
    const sources = element("div", "citation-panel");
    sources.append(element("strong", "", "منابع بازیابی‌شده"));
    citations.forEach((citation) => {
      const link = element("a", "citation-link", citation.title);
      link.href = citation.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      const detail = element("small", "", [
        citation.issuingAuthority,
        citation.officialIdentifier,
        `انتشار: ${citation.publicationDate}`,
        citation.effectiveFrom ? `اعتبار از: ${citation.effectiveFrom}` : "",
        citation.effectiveTo ? `اعتبار تا: ${citation.effectiveTo}` : "",
        citation.status
      ].filter(Boolean).join(" · "));
      const wrapper = element("div", "citation-item");
      wrapper.append(link, detail);
      sources.append(wrapper);
    });
    body.append(sources);
  }
  row.append(avatar, body);
  transcript.append(row);
  transcript.hidden = false;
  welcome.hidden = true;
  content.scrollTop = content.scrollHeight;
  window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
}

function appendSpecialistReports(reports: SpecialistReport[]): void {
  if (!reports.length) return;
  const panel = element("div", "specialist-panel");
  panel.append(element("strong", "specialist-panel-title", "گزارش ایجنت‌های تخصصی"));
  reports.forEach((report) => {
    const item = element("div", "specialist-report");
    const header = element("div", "specialist-report-header");
    header.append(
      element("span", "specialist-report-name", report.name),
      element("span", report.status === "completed" ? "specialist-report-status" : "specialist-report-status unavailable",
        report.status === "completed" ? "تکمیل شد" : "در دسترس نبود")
    );
    item.append(header, element("p", "specialist-report-summary", report.summary));
    panel.append(item);
  });
  transcript.append(panel);
}

function appendArtifacts(artifacts: AgentArtifactMetadata[]): void {
  if (!artifacts.length) return;
  artifacts.forEach((artifact) => {
    const card = element("div", "artifact-card");
    const info = element("div", "artifact-info");
    info.append(element("strong", "", artifact.title));
    info.append(element("span", "artifact-meta", `${artifact.artifactType} · پیش‌نویس · ${new Date(artifact.createdAt).toLocaleString("fa-IR")}`));
    const download = element("button", "artifact-download", "دریافت سند");
    download.type = "button";
    download.addEventListener("click", async () => {
      download.disabled = true;
      download.textContent = "در حال دریافت…";
      try {
        const saved = await request<{ id: string; title: string; mimeType: string; content: string; status: string }>(
          `/v1/artifacts/${encodeURIComponent(artifact.id)}`
        );
        const blob = new Blob([saved.content], { type: saved.mimeType || "text/markdown;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const link = element("a");
        link.href = url;
        link.download = `${saved.title.replace(/[^\p{L}\p{N}\s._-]/gu, "").trim() || "toman-document"}.md`;
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 15_000);
        download.textContent = "دریافت شد";
      } catch (error) {
        download.textContent = "تلاش دوباره";
        card.append(element("div", "approval-error", error instanceof Error ? error.message : "دریافت سند ناموفق بود."));
      } finally {
        download.disabled = false;
      }
    });
    card.append(info, download);
    transcript.append(card);
  });
}

function appendWorkflowPlans(toolResults: Array<{ name: string; result: unknown }>): void {
  for (const item of toolResults) {
    if (item.name !== "workflow_plan_create" || !item.result || typeof item.result !== "object") continue;
    const workflow = item.result as {
      id?: string;
      title?: string;
      goal?: string;
      status?: string;
      steps?: Array<{ id: string; title: string; status: string; actionClass: string; dependsOn?: string[] }>;
    };
    if (typeof workflow.id !== "string" || typeof workflow.title !== "string" || !Array.isArray(workflow.steps)) continue;

    const card = element("section", "workflow-card");
    card.append(element("div", "workflow-kicker", "برنامه کاری ذخیره شد"));
    card.append(element("strong", "workflow-title", workflow.title));
    if (workflow.goal) card.append(element("p", "workflow-goal", workflow.goal));
    const list = element("ol", "workflow-steps");
    for (const step of workflow.steps) {
      const row = element("li", "workflow-step");
      const title = element("span", "workflow-step-title", step.title);
      const statusText: Record<string, string> = {
        pending: "در انتظار شروع",
        in_progress: "در حال انجام",
        waiting_for_user: "منتظر اطلاعات شما",
        waiting_for_approval: "منتظر تأیید انسانی",
        blocked: "متوقف",
        completed_reported: "تکمیل به اعلام کاربر"
      };
      const meta = element("span", "workflow-step-status", statusText[step.status] ?? step.status);
      row.append(title, meta);
      list.append(row);
    }
    card.append(list);
    const note = element("p", "workflow-note", "این برنامه فقط مراحل و وضعیت‌ها را ثبت و پیگیری می‌کند؛ ثبت برنامه یا فعال‌سازی آن به‌تنهایی هیچ پرداخت، رزرو حمل، ارسال دولتی یا تراکنش بلاکچینی را اجرا نمی‌کند.");
    card.append(note);
    if (workflow.status === "draft") {
      const activate = element("button", "workflow-activate", "شروع پیگیری مراحل");
      activate.type = "button";
      activate.addEventListener("click", async () => {
        activate.disabled = true;
        try {
          await request(`/v1/workflows/${encodeURIComponent(workflow.id!)}/activate`, {
            method: "POST",
            body: JSON.stringify({})
          });
          activate.textContent = "پیگیری فعال شد";
          activate.disabled = true;
          card.append(element("p", "workflow-note", "گردش‌کار فعال شد. اجرای اقدامات بیرونی همچنان به اتصال مجاز و تأییدهای جداگانه نیاز دارد."));
        } catch (error) {
          activate.disabled = false;
          activate.textContent = "تلاش دوباره";
          card.append(element("p", "approval-error", error instanceof Error ? error.message : "فعال‌سازی ناموفق بود."));
        }
      });
      card.append(activate);
    }
    transcript.append(card);
  }
}

function appendApprovals(approvals: AgentApproval[]): void {
  if (!approvals.length) return;
  approvals.forEach((approval) => {
    const card = element("div", "approval-card");
    card.append(element("div", "approval-kicker", "نیازمند بررسی و تأیید"));
    card.append(element("strong", "", approval.summary));
    card.append(element("p", "", `نوع اقدام: ${approval.toolName} · مهلت: ${new Date(approval.expiresAt).toLocaleString("fa-IR")}`));
    const actions = element("div", "approval-actions");
    const approve = element("button", "approval-approve", "ثبت تأیید");
    const reject = element("button", "approval-reject", "رد درخواست");
    approve.type = reject.type = "button";
    approve.addEventListener("click", () => decideApproval(approval.id, approval.toolName, true, card, approve, reject));
    reject.addEventListener("click", () => decideApproval(approval.id, approval.toolName, false, card, approve, reject));
    actions.append(approve, reject);
    card.append(actions);
    transcript.append(card);
  });
}

async function getToken(): Promise<string> {
  const token = await auth?.getAccessToken();
  if (!token) throw new Error("برای استفاده از ایجنت، ورود به حساب کاربری لازم است.");
  return token;
}

function renderAttachmentPanel(): void {
  attachmentPanel.replaceChildren();
  attachmentPanel.hidden = selectedAttachments.length === 0;
  selectedAttachments.forEach((attachment) => {
    const chip = element("div", "attachment-chip");
    const title = element("span", "attachment-chip-title", attachment.fileName);
    const status = element("span", attachment.extractionStatus === "extracted" ? "attachment-chip-status" : "attachment-chip-status warning",
      attachment.extractionStatus === "extracted"
        ? `${attachment.extractedCharacters.toLocaleString("fa-IR")} نویسه`
        : "متن قابل استخراج نیست؛ احتمالاً نیازمند OCR");
    const remove = element("button", "attachment-remove", "×");
    remove.type = "button";
    remove.setAttribute("aria-label", `حذف پیوست ${attachment.fileName}`);
    remove.addEventListener("click", () => {
      selectedAttachments = selectedAttachments.filter((item) => item.id !== attachment.id);
      renderAttachmentPanel();
    });
    chip.append(title, status, remove);
    attachmentPanel.append(chip);
  });
}

async function uploadAttachment(file: File): Promise<void> {
  const maxBytes = 8 * 1024 * 1024;
  if (file.size < 1 || file.size > maxBytes) throw new Error("حجم فایل باید کمتر از ۸ مگابایت باشد.");
  if (selectedAttachments.length >= 5) throw new Error("حداکثر ۵ فایل را می‌توانید به یک پیام پیوست کنید.");
  const ext = file.name.toLowerCase().split(".").pop() ?? "";
  const mimeByExtension: Record<string, string> = {
    pdf: "application/pdf",
    txt: "text/plain",
    md: "text/markdown",
    csv: "text/csv",
    json: "application/json"
  };
  const mimeType = mimeByExtension[ext] || file.type || "";
  if (!mimeType) throw new Error("فرمت فایل پشتیبانی نمی‌شود.");
  if (!conversationId) {
    conversationId = crypto.randomUUID();
    sessionStorage.setItem(storageKey, conversationId);
  }
  const token = await getToken();
  const params = new URLSearchParams({ fileName: file.name });
  const response = await fetch(
    `${apiBaseUrl}/v1/conversations/${encodeURIComponent(conversationId)}/attachments?${params.toString()}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
        "x-file-mime": mimeType
      },
      body: file,
      cache: "no-store"
    }
  );
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = body && typeof body === "object" && "error" in body && typeof body.error === "string"
      ? body.error : `HTTP_${response.status}`;
    throw new Error(reason);
  }
  const result = body as { attachment: AgentAttachmentMetadata };
  selectedAttachments.push(result.attachment);
  renderAttachmentPanel();
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!apiBaseUrl) throw new Error("نشانی API ایجنت در تنظیمات محیط میزبان تعریف نشده است.");
  const token = await getToken();
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  headers.set("accept", "application/json");
  if (init.body) headers.set("content-type", "application/json");
  const response = await fetch(`${apiBaseUrl}${path}`, { ...init, headers, cache: "no-store" });
  const result: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = result && typeof result === "object" && "error" in result && typeof result.error === "string"
      ? result.error : `HTTP_${response.status}`;
    throw new Error(reason);
  }
  return result as T;
}

function appendCompensationControls(
  host: HTMLElement,
  workflowId: string,
  step: CompensationWorkflowStep,
  workflowActive: boolean
): void {
  if (step.compensationExecution) {
    host.append(element("p", "notification-message",
      `وضعیت جبران: ${step.compensationExecution.status}${step.compensationExecution.errorCode ? " · " + step.compensationExecution.errorCode : ""}`));
    return;
  }
  if (step.execution?.status !== "succeeded" ||
      !["external", "requires_human_approval"].includes(step.actionClass)) return;
  if (!workflowActive) {
    host.append(element("p", "notification-message",
      "درخواست جبران فقط در گردش‌کار فعال قابل ایجاد یا ارسال است."));
    return;
  }

  const start = element("button", "notification-action",
    step.compensationApprovalId ? "بررسی درخواست جبران موجود" : "درخواست عملیات جبران");
  start.type = "button";
  start.addEventListener("click", async () => {
    start.disabled = true;
    try {
      if (step.compensationApprovalId) {
        const response = await request<{ approvals: AgentApproval[] }>("/v1/approvals");
        const approval = response.approvals.find((item) => item.id === step.compensationApprovalId);
        if (!approval) throw new Error("درخواست جبران در فهرست مجاز تأییدها پیدا نشد.");
        appendCompensationApprovalControls(host, workflowId, step.id, approval);
      } else {
        appendCompensationForm(host, workflowId, step);
      }
    } catch (error) {
      host.append(element("p", "approval-error",
        error instanceof Error ? error.message : "بارگذاری درخواست جبران ناموفق بود."));
    } finally {
      start.disabled = false;
    }
  });
  host.append(start);
}

function appendCompensationForm(
  host: HTMLElement,
  workflowId: string,
  step: CompensationWorkflowStep
): void {
  const form = element("form", "compensation-form");
  const toolName = element("input", "compensation-input");
  toolName.type = "text";
  toolName.required = true;
  toolName.maxLength = 100;
  toolName.placeholder = "شناسهٔ ابزار جبران ثبت‌شده در سرور";
  const summary = element("input", "compensation-input");
  summary.type = "text";
  summary.required = true;
  summary.maxLength = 500;
  summary.placeholder = "شرح روشن عملیات جبران";
  const reason = element("textarea", "compensation-input");
  reason.required = true;
  reason.rows = 2;
  reason.maxLength = 1_000;
  reason.placeholder = "چرا عملیات اصلی باید جبران شود؟";
  const parameters = element("textarea", "compensation-input");
  parameters.required = true;
  parameters.rows = 4;
  parameters.maxLength = 16_384;
  parameters.placeholder = '{ "providerReference": "..." }';
  const hint = element("small", "notification-date",
    "پارامترها باید دقیقاً با قرارداد آداپتور جبران سرور سازگار باشند. این فرم فقط درخواست تأیید می‌سازد و هیچ عملیات بیرونی انجام نمی‌دهد.");
  const submit = element("button", "notification-action", "ایجاد درخواست تأیید جبران");
  submit.type = "submit";
  const cancel = element("button", "notification-action", "بستن فرم");
  cancel.type = "button";
  cancel.addEventListener("click", () => form.remove());
  form.append(
    element("label", "compensation-label", "نام ابزار سروری"),
    toolName,
    element("label", "compensation-label", "خلاصه"),
    summary,
    element("label", "compensation-label", "دلیل"),
    reason,
    element("label", "compensation-label", "پارامترهای JSON"),
    parameters,
    hint,
    submit,
    cancel
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    let input: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(parameters.value);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("پارامترها باید یک شیء JSON باشند.");
      }
      input = parsed as Record<string, unknown>;
    } catch (error) {
      form.append(element("p", "approval-error",
        error instanceof Error ? error.message : "JSON پارامترها معتبر نیست."));
      return;
    }
    submit.disabled = true;
    try {
      const result = await request<{ approval: AgentApproval; execution: string }>(
        `/v1/workflows/${encodeURIComponent(workflowId)}/steps/${encodeURIComponent(step.id)}/compensation`,
        {
          method: "POST",
          body: JSON.stringify({
            toolName: toolName.value.trim(),
            summary: summary.value.trim(),
            reason: reason.value.trim(),
            input
          })
        }
      );
      form.remove();
      host.append(element("p", "approval-result",
        "درخواست جبران به‌صورت مستقل ذخیره شد؛ هنوز اجرا نشده و نیازمند تأیید انسانی است."));
      appendCompensationApprovalControls(host, workflowId, step.id, result.approval);
      void refreshNotifications().catch(() => undefined);
    } catch (error) {
      submit.disabled = false;
      form.append(element("p", "approval-error",
        error instanceof Error ? error.message : "ساخت درخواست جبران ناموفق بود."));
    }
  });
  host.append(form);
}

function appendCompensationApprovalControls(
  host: HTMLElement,
  workflowId: string,
  stepId: string,
  approval: AgentApproval
): void {
  host.append(element("p", "notification-message",
    `درخواست جبران: ${approval.summary} · وضعیت: ${approval.status}`));
  if (approval.status === "pending") {
    const approve = element("button", "notification-action", "تأیید مستقل درخواست جبران");
    approve.type = "button";
    const reject = element("button", "notification-action", "رد درخواست جبران");
    reject.type = "button";
    approve.addEventListener("click", async () => {
      approve.disabled = reject.disabled = true;
      try {
        await request(`/v1/approvals/${encodeURIComponent(approval.id)}/approve`, {
          method: "POST", body: JSON.stringify({})
        });
        host.append(element("p", "approval-result",
          "تأیید جبران ثبت شد؛ عملیات هنوز اجرا نشده است."));
        approve.remove();
        reject.remove();
        appendCompensationDispatchButton(host, workflowId, stepId);
      } catch (error) {
        approve.disabled = reject.disabled = false;
        host.append(element("p", "approval-error",
          error instanceof Error ? error.message : "ثبت تأیید ناموفق بود."));
      }
    });
    reject.addEventListener("click", async () => {
      approve.disabled = reject.disabled = true;
      try {
        await request(`/v1/approvals/${encodeURIComponent(approval.id)}/reject`, {
          method: "POST", body: JSON.stringify({ reason: "درخواست جبران توسط مالک رد شد." })
        });
        host.append(element("p", "approval-result", "درخواست جبران رد شد؛ هیچ عملیاتی اجرا نشد."));
        approve.remove();
        reject.remove();
      } catch (error) {
        approve.disabled = reject.disabled = false;
        host.append(element("p", "approval-error",
          error instanceof Error ? error.message : "رد درخواست ناموفق بود."));
      }
    });
    host.append(approve, reject);
  } else if (approval.status === "approved") {
    appendCompensationDispatchButton(host, workflowId, stepId);
  } else {
    host.append(element("p", "notification-message",
      "این درخواست تأیید نشده است. برای جلوگیری از ارسال دوباره، درخواست جدید به‌صورت خودکار ساخته نمی‌شود."));
  }
}

function appendCompensationDispatchButton(
  host: HTMLElement,
  workflowId: string,
  stepId: string
): void {
  const dispatch = element("button", "notification-action", "ارسال جداگانه به دروازه اجرای جبران");
  dispatch.type = "button";
  dispatch.addEventListener("click", async () => {
    dispatch.disabled = true;
    try {
      const result = await request<{ job: { id: string; status: string; attempts: number; maxAttempts: number; runAt: string } }>(
        `/v1/workflows/${encodeURIComponent(workflowId)}/steps/${encodeURIComponent(stepId)}/compensation/dispatch`,
        { method: "POST", body: JSON.stringify({}) }
      );
      dispatch.remove();
      const status = element("p", "approval-result",
        `Job جبران در صف ثبت شد · ${result.job.id} · ${result.job.status}`);
      host.append(status);
      const refresh = element("button", "notification-action", "به‌روزرسانی وضعیت جبران");
      refresh.type = "button";
      refresh.addEventListener("click", async () => {
        refresh.disabled = true;
        try {
          const latest = await request<{ job: { status: string; attempts: number; errorCode?: string } }>(
            `/v1/execution/jobs/${encodeURIComponent(result.job.id)}`
          );
          status.textContent = `وضعیت جبران: ${latest.job.status} · تلاش: ${latest.job.attempts}${latest.job.errorCode ? " · " + latest.job.errorCode : ""}`;
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : "خواندن وضعیت ناموفق بود.";
        } finally {
          refresh.disabled = false;
        }
      });
      host.append(refresh);
      void refreshNotifications().catch(() => undefined);
    } catch (error) {
      dispatch.disabled = false;
      host.append(element("p", "approval-error",
        error instanceof Error ? error.message : "ارسال جبران ناموفق بود."));
    }
  });
  host.append(dispatch);
}

async function refreshNotifications(): Promise<void> {
  const result = await request<AgentNotificationList>("/v1/notifications?limit=50");
  notificationButton.textContent = `اعلان‌ها (${result.unreadCount.toLocaleString("fa-IR")})`;
  const count = notificationPanelHeader.querySelector(".notification-unread-count");
  if (count) count.textContent = `خوانده‌نشده: ${result.unreadCount.toLocaleString("fa-IR")}`;
  notificationList.replaceChildren();
  if (!result.notifications.length) {
    notificationList.append(element("p", "notification-empty", "اعلان تازه‌ای وجود ندارد."));
    return;
  }
  for (const notification of result.notifications) {
    const card = element("article", notification.readAt ? "notification-item read" : "notification-item");
    const header = element("div", "notification-item-header");
    header.append(
      element("strong", "", notification.title),
      element("time", "notification-date", new Date(notification.createdAt).toLocaleString("fa-IR"))
    );
    card.append(header, element("p", "notification-message", notification.message));
    const actions = element("div", "notification-actions");
    const openWorkflow = element("button", "notification-action", "مشاهدهٔ گردش‌کار");
    openWorkflow.type = "button";
    openWorkflow.addEventListener("click", async () => {
      openWorkflow.disabled = true;
      try {
        const response = await request<{ workflow: {
          title: string; status: string; revision: number;
          steps: CompensationWorkflowStep[];
        } }>(`/v1/workflows/${encodeURIComponent(notification.resource.id)}`);
        const workflow = response.workflow;
        const detail = element("div", "notification-workflow-detail");
        detail.append(element("strong", "", workflow.title));
        detail.append(element("small", "", `وضعیت: ${workflow.status} · نسخه: ${workflow.revision}`));
        for (const step of workflow.steps) {
          const suffix = [
            step.execution ? `اجرا: ${step.execution.status}` : "",
            step.compensationExecution ? `جبران: ${step.compensationExecution.status}` : ""
          ].filter(Boolean).join(" · ");
          const stepRow = element("div", "notification-step-row");
          stepRow.append(element("p", "", `${step.title} · ${step.status}${suffix ? " · " + suffix : ""}`));
          appendCompensationControls(
            stepRow, notification.resource.id, step, workflow.status === "active"
          );
          detail.append(stepRow);
        }
        card.append(detail);
      } catch (error) {
        card.append(element("p", "approval-error", error instanceof Error ? error.message : "خواندن گردش‌کار ناموفق بود."));
      } finally {
        openWorkflow.disabled = false;
      }
    });
    actions.append(openWorkflow);
    if (!notification.readAt) {
      const markRead = element("button", "notification-action", "خواندم");
      markRead.type = "button";
      markRead.addEventListener("click", async () => {
        markRead.disabled = true;
        try {
          await request(`/v1/notifications/${encodeURIComponent(notification.id)}/read`, {
            method: "POST", body: JSON.stringify({})
          });
          await refreshNotifications();
        } catch (error) {
          markRead.disabled = false;
          card.append(element("p", "approval-error", error instanceof Error ? error.message : "ثبت وضعیت اعلان ناموفق بود."));
        }
      });
      actions.append(markRead);
    }
    card.append(actions);
    notificationList.append(card);
  }
}

const remoteA2AStateLabels: Record<RemoteA2ATask["stateCategory"], string> = {
  submitted: "ثبت‌شده در مقصد",
  working: "در حال انجام",
  input_required: "منتظر ورودی",
  completed: "تکمیل‌شده طبق گزارش مقصد",
  canceled: "لغوشده در مقصد",
  failed: "ناموفق",
  rejected: "ردشده",
  unknown: "وضعیت نامشخص",
  message: "پاسخ یک‌باره"
};

type LocalA2AOwnerSigningKeyStatus = {
  configured: boolean;
  tenantId: string;
  ownerId: string;
  keyId?: string;
  algorithm?: "ECDSA-P256-SHA256";
  createdAt?: string;
};

const A2A_NON_DELEGABLE_ACTIONS = [
  "payments", "asset_transfers", "contract_signatures",
  "government_filings", "blockchain_transactions", "binding_legal_decisions"
] as const;

function a2aStableJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(a2aStableJson).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map((key) =>
      JSON.stringify(key) + ":" + a2aStableJson(record[key])
    ).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

function a2aBytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function a2aBytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function a2aOwnerKeyId(publicKeyJwk: { kty: string; crv: string; x: string; y: string }): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(a2aStableJson({
      kty: publicKeyJwk.kty, crv: publicKeyJwk.crv, x: publicKeyJwk.x, y: publicKeyJwk.y
    }))
  );
  return a2aBytesToHex(new Uint8Array(digest));
}

async function signA2AMessage(privateKey: CryptoKey, message: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(message)
  );
  return a2aBytesToBase64Url(new Uint8Array(signature));
}

async function signA2ADelegation(input: {
  privateKey: CryptoKey;
  tenantId: string;
  ownerId: string;
  integrationId: string;
  remoteAgentBaseUrl: string;
  task: string;
  mandateNonce: string;
  mandate: {
    purpose: string;
    dataClasses: Array<"public" | "business_confidential" | "personal_data">;
    allowedOutputs: Array<"analysis" | "draft" | "structured_data" | "status_updates">;
    expiresAt: string;
    maxOutputCharacters: number;
  };
}): Promise<{ signature: string; taskDigest: string; mandateDigest: string }> {
  const mandate = {
    purpose: input.mandate.purpose.trim(),
    dataClasses: [...input.mandate.dataClasses],
    allowedOutputs: [...input.mandate.allowedOutputs],
    expiresAt: new Date(Date.parse(input.mandate.expiresAt)).toISOString(),
    maxOutputCharacters: input.mandate.maxOutputCharacters,
    nonDelegableActions: A2A_NON_DELEGABLE_ACTIONS
  };
  const canonicalTask = JSON.stringify({
    integrationId: input.integrationId,
    skillId: null,
    task: input.task
  });
  const [taskDigestBytes, mandateDigestBytes] = await Promise.all([
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalTask)),
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(a2aStableJson(mandate)))
  ]);
  const taskDigest = a2aBytesToHex(new Uint8Array(taskDigestBytes));
  const mandateDigest = a2aBytesToHex(new Uint8Array(mandateDigestBytes));
  const message = a2aStableJson({
    domain: "TOMAN-A2A-MANDATE-V1",
    tenantId: input.tenantId,
    ownerId: input.ownerId,
    integrationId: input.integrationId,
    remoteAgentBaseUrl: input.remoteAgentBaseUrl,
    confirmExternalDataSharing: true,
    confirmMandate: true,
    taskDigest,
    mandateDigest,
    mandateNonce: input.mandateNonce,
    mandate
  });
  return {
    signature: await signA2AMessage(input.privateKey, message),
    taskDigest,
    mandateDigest
  };
}

function createA2ARevocationMessage(input: {
  tenantId: string;
  ownerId: string;
  delegationId: string;
  mandateDigest: string;
  revokedAt: string;
}): string {
  return a2aStableJson({
    domain: "TOMAN-A2A-MANDATE-REVOCATION-V1",
    tenantId: input.tenantId,
    ownerId: input.ownerId,
    delegationId: input.delegationId,
    mandateDigest: input.mandateDigest,
    revokedAt: new Date(Date.parse(input.revokedAt)).toISOString()
  });
}

function openA2AKeyDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open("toman-agent-private-keys", 1);
    opening.onupgradeneeded = () => {
      if (!opening.result.objectStoreNames.contains("owner-signing-keys")) {
        opening.result.createObjectStore("owner-signing-keys");
      }
    };
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error ?? new Error("A2A_KEY_DATABASE_OPEN_FAILED"));
  });
}

async function saveA2APrivateKey(keyId: string, privateKey: CryptoKey): Promise<void> {
  const db = await openA2AKeyDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("owner-signing-keys", "readwrite");
      transaction.objectStore("owner-signing-keys").put(privateKey, keyId);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error("A2A_KEY_SAVE_FAILED"));
      transaction.onabort = () => reject(transaction.error ?? new Error("A2A_KEY_SAVE_ABORTED"));
    });
  } finally {
    db.close();
  }
}

async function loadA2APrivateKey(keyId: string): Promise<CryptoKey | undefined> {
  const db = await openA2AKeyDatabase();
  try {
    return await new Promise<CryptoKey | undefined>((resolve, reject) => {
      const transaction = db.transaction("owner-signing-keys", "readonly");
      const reading = transaction.objectStore("owner-signing-keys").get(keyId);
      reading.onsuccess = () => resolve(reading.result as CryptoKey | undefined);
      reading.onerror = () => reject(reading.error ?? new Error("A2A_KEY_LOAD_FAILED"));
    });
  } finally {
    db.close();
  }
}

async function refreshA2AOwnerKeyControls(): Promise<boolean> {
  const status = await request<LocalA2AOwnerSigningKeyStatus>("/v1/integrations/a2a/mandate-keys/active");
  if (!status.configured || !status.keyId) {
    remoteOwnerKeyButton.hidden = false;
    remoteOwnerKeyButton.disabled = false;
    remoteOwnerKeyButton.textContent = "راه‌اندازی کلید امضای مالک";
    remoteRotateOwnerKeyButton.hidden = true;
    remoteTaskCreateButton.disabled = true;
    return false;
  }
  remoteOwnerKeyButton.hidden = true;
  const privateKey = await loadA2APrivateKey(status.keyId);
  remoteTaskCreateButton.disabled = !privateKey;
  remoteRotateOwnerKeyButton.hidden = false;
  remoteRotateOwnerKeyButton.disabled = !privateKey;
  remoteRotateOwnerKeyButton.textContent = privateKey ? "چرخش کلید امضای مالک" : "کلید قبلی برای چرخش در دسترس نیست";
  if (!privateKey) {
    remoteTasksList.prepend(element("p", "approval-error",
      "کلید خصوصی قبلی فقط در مرورگری که آن را ایجاد کرده ذخیره شده است. بدون آن، چرخش امن ممکن نیست و هیچ راه دورزدنی برای جایگزینی کلید وجود ندارد."));
  }
  return Boolean(privateKey);
}

async function setupA2AOwnerSigningKey(): Promise<void> {
  const status = await request<LocalA2AOwnerSigningKeyStatus>("/v1/integrations/a2a/mandate-keys/active");
  if (status.configured) throw new Error("برای این حساب قبلاً کلید امضا ثبت شده است؛ این نسخه هنوز چرخش یا بازیابی کلید را ارائه نمی‌کند.");
  if (!globalThis.crypto?.subtle || !globalThis.indexedDB) throw new Error("مرورگر از WebCrypto یا IndexedDB پشتیبانی نمی‌کند.");

  const challenge = await request<{ challengeId: string; message: string; expiresAt: string }>(
    "/v1/integrations/a2a/mandate-keys/challenge",
    { method: "POST", body: JSON.stringify({}) }
  );
  if (Date.parse(challenge.expiresAt) <= Date.now()) {
    throw new Error("مهلت چالش ثبت کلید تمام شده است؛ دوباره تلاش کنید.");
  }
  const accepted = window.confirm(
    "ثبت کلید امضای مالک TOMAN\n\n" +
    "این اقدام یک کلید P-256 غیرقابل‌استخراج در همین مرورگر ایجاد می‌کند. کلید خصوصی به سرور ارسال نمی‌شود.\n\n" +
    "پیام دقیق مورد امضا:\n" + challenge.message +
    "\n\nانقضای چالش: " + new Date(challenge.expiresAt).toLocaleString("fa-IR") +
    "\n\nفقط در صورتی ادامه دهید که این حساب و ثبت کلید را تأیید می‌کنید."
  );
  if (!accepted) throw new Error("ثبت کلید توسط کاربر لغو شد.");

  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
  ) as CryptoKeyPair;
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  if (exported.kty !== "EC" || exported.crv !== "P-256" || !exported.x || !exported.y) {
    throw new Error("استخراج کلید عمومی امضای مالک ناموفق بود.");
  }
  const publicKeyJwk = { kty: "EC" as const, crv: "P-256" as const, x: exported.x, y: exported.y };
  const keyId = await a2aOwnerKeyId(publicKeyJwk);
  const proofSignature = await signA2AMessage(pair.privateKey, challenge.message);

  // IndexedDB stores the non-extractable CryptoKey; neither private key bytes nor JWK
  // private parameters are exported or sent to the API.
  await saveA2APrivateKey(keyId, pair.privateKey);
  const registered = await request<{ keyId: string; configured: true }>(
    "/v1/integrations/a2a/mandate-keys/register",
    {
      method: "POST",
      body: JSON.stringify({ challengeId: challenge.challengeId, publicKeyJwk, proofSignature })
    }
  );
  if (registered.keyId !== keyId) throw new Error("شناسه کلید ثبت‌شده با کلید محلی مطابقت ندارد.");
  await refreshA2AOwnerKeyControls();
  remoteTasksList.prepend(element("p", "approval-result",
    "کلید امضای مالک ثبت شد. کلید خصوصی غیرقابل‌استخراج در IndexedDB همین مرورگر نگهداری می‌شود و به سرور ارسال نشده است."));
}

async function rotateA2AOwnerSigningKeyInBrowser(): Promise<void> {
  if (!globalThis.crypto?.subtle || !globalThis.indexedDB) {
    throw new Error("مرورگر از WebCrypto یا IndexedDB پشتیبانی نمی‌کند.");
  }
  const status = await request<LocalA2AOwnerSigningKeyStatus>("/v1/integrations/a2a/mandate-keys/active");
  if (!status.configured || !status.keyId) throw new Error("کلید فعالی برای چرخش ثبت نشده است.");
  const currentPrivateKey = await loadA2APrivateKey(status.keyId);
  if (!currentPrivateKey) throw new Error("کلید خصوصی قبلی در این مرورگر موجود نیست؛ چرخش بدون اثبات مالکیت کلید فعلی مجاز نیست.");

  const proposedPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
  ) as CryptoKeyPair;
  const exported = await crypto.subtle.exportKey("jwk", proposedPair.publicKey);
  if (exported.kty !== "EC" || exported.crv !== "P-256" || !exported.x || !exported.y) {
    throw new Error("استخراج کلید عمومی جدید ناموفق بود.");
  }
  const proposedPublicKeyJwk = { kty: "EC" as const, crv: "P-256" as const, x: exported.x, y: exported.y };
  const proposedKeyId = await a2aOwnerKeyId(proposedPublicKeyJwk);
  const challenge = await request<{
    challengeId: string; message: string; expiresAt: string; currentKeyId: string; proposedKeyId: string;
  }>("/v1/integrations/a2a/mandate-keys/rotate/challenge", {
    method: "POST", body: JSON.stringify({ publicKeyJwk: proposedPublicKeyJwk })
  });
  if (challenge.currentKeyId !== status.keyId || challenge.proposedKeyId !== proposedKeyId ||
      Date.parse(challenge.expiresAt) <= Date.now()) {
    throw new Error("چالش چرخش کلید با وضعیت فعلی مطابقت ندارد یا منقضی شده است.");
  }
  const accepted = window.confirm(
    "چرخش کلید امضای مالک TOMAN\n\n" +
    "کلید فعلی و کلید جدید باید هر دو این پیام را امضا کنند. کلید خصوصی جدید فقط در همین مرورگر ذخیره می‌شود. " +
    "پس از چرخش، کلید قبلی برای امضای mandateهای جدید معتبر نخواهد بود.\n\n" +
    "کلید فعلی: " + status.keyId + "\nکلید جدید: " + proposedKeyId +
    "\n\nپیام دقیق مورد امضا:\n" + challenge.message +
    "\n\nانقضای چالش: " + new Date(challenge.expiresAt).toLocaleString("fa-IR")
  );
  if (!accepted) throw new Error("چرخش کلید توسط کاربر لغو شد.");

  const currentKeySignature = await signA2AMessage(currentPrivateKey, challenge.message);
  const proposedKeySignature = await signA2AMessage(proposedPair.privateKey, challenge.message);
  // Persist the new non-extractable key locally before the server switches the active key.
  await saveA2APrivateKey(proposedKeyId, proposedPair.privateKey);
  const rotated = await request<{ keyId: string; previousKeyId: string }>(
    "/v1/integrations/a2a/mandate-keys/rotate",
    {
      method: "POST",
      body: JSON.stringify({
        challengeId: challenge.challengeId, currentKeySignature, proposedKeySignature
      })
    }
  );
  if (rotated.keyId !== proposedKeyId || rotated.previousKeyId !== status.keyId) {
    throw new Error("پاسخ چرخش کلید با کلیدهای محلی مطابقت ندارد.");
  }
  await refreshA2AOwnerKeyControls();
  remoteTasksList.prepend(element("p", "approval-result",
    "کلید امضای مالک با موفقیت چرخید. کلید جدید در IndexedDB همین مرورگر ذخیره شده است. کلید قبلی فقط برای تأیید امضای لغو mandateهایی نگهداری می‌شود که قبلاً با آن امضا شده‌اند و دیگر مجاز به ایجاد واگذاری جدید نیست."));
}

type A2ADelegationHandoffPayload = {
  handoffId: string;
  integrationId: string;
  task: string;
  mandate: {
    purpose: string;
    dataClasses: Array<"public" | "business_confidential" | "personal_data">;
    allowedOutputs: Array<"analysis" | "draft" | "structured_data" | "status_updates">;
    expiresAt: string;
    maxOutputCharacters: number;
  };
  expiresAt: string;
};

async function openRemoteA2ACreationForm(prefill?: A2ADelegationHandoffPayload): Promise<void> {
  remoteTaskCreateForm.replaceChildren();
  remoteTaskCreateForm.hidden = false;
  const form = element("form", "remote-a2a-form");
  form.append(element("strong", "", "واگذاری یک کار به ایجنت همکار"));
  form.append(element("p", "remote-a2a-meta",
    "اطلاعاتی را که اجازهٔ اشتراک دارد، نوع خروجی و مهلت را دقیق مشخص کنید. این mandate اختیار پرداخت، امضا یا اجرای تراکنش ایجاد نمی‌کند."));

  const agentsResult = await request<{ agents: RemoteA2AAgent[] }>("/v1/integrations/a2a");
  const availableAgents = agentsResult.agents.filter((agent) => agent.enabled);
  if (!availableAgents.length) {
    remoteTaskCreateForm.append(element("p", "notification-empty", "هیچ ایجنت همکار فعالی برای این مستأجر تنظیم نشده است."));
    return;
  }

  const agentLabel = element("label", "remote-a2a-label", "ایجنت مقصد");
  const agentSelect = element("select", "remote-a2a-field");
  for (const agent of availableAgents) {
    const option = element("option");
    option.value = agent.id;
    option.textContent = agent.name;
    agentSelect.append(option);
  }
  agentLabel.append(agentSelect);
  form.append(agentLabel);
  if (prefill) {
    if (!availableAgents.some((agent) => agent.id === prefill.integrationId)) {
      throw new Error("ایجنت مقصد handoff دیگر فعال یا در دسترس نیست.");
    }
    agentSelect.value = prefill.integrationId;
    agentSelect.disabled = true;
  }

  const taskLabel = element("label", "remote-a2a-label", "شرح دقیق وظیفه");
  const taskInput = element("textarea", "remote-a2a-field");
  taskInput.rows = 4;
  taskInput.maxLength = 12_000;
  taskInput.required = true;
  taskInput.placeholder = "مثلاً: پیش‌نویس قرارداد را از نظر بندهای فسخ و مسئولیت بررسی کن.";
  taskLabel.append(taskInput);
  form.append(taskLabel);
  if (prefill) taskInput.value = prefill.task;

  const purposeLabel = element("label", "remote-a2a-label", "هدف این واگذاری");
  const purposeInput = element("input", "remote-a2a-field");
  purposeInput.type = "text";
  purposeInput.maxLength = 500;
  purposeInput.required = true;
  purposeInput.placeholder = "مثلاً: تهیه گزارش اولیه برای بررسی انسانی";
  purposeLabel.append(purposeInput);
  form.append(purposeLabel);
  if (prefill) purposeInput.value = prefill.mandate.purpose;

  const makeChecks = <T extends string>(
    heading: string,
    options: ReadonlyArray<readonly [T, string]>,
    defaults: readonly T[] = []
  ): { wrapper: HTMLElement; inputs: Array<{ value: T; input: HTMLInputElement }> } => {
    const wrapper = element("fieldset", "remote-a2a-check-group");
    wrapper.append(element("legend", "", heading));
    const inputs = options.map(([value, labelText]) => {
      const label = element("label", "remote-a2a-check");
      const input = element("input");
      input.type = "checkbox";
      input.value = value;
      input.checked = defaults.includes(value);
      label.append(input, element("span", "", labelText));
      wrapper.append(label);
      return { value, input };
    });
    return { wrapper, inputs };
  };

  const dataGroup = makeChecks("طبقه‌بندی داده‌ای که اجازهٔ اشتراک دارد", [
    ["public", "عمومی"],
    ["business_confidential", "محرمانهٔ تجاری"],
    ["personal_data", "اطلاعات شخصی"]
  ] as const);
  const outputGroup = makeChecks("خروجی‌های مجاز ایجنت", [
    ["analysis", "تحلیل"],
    ["draft", "پیش‌نویس"],
    ["structured_data", "دادهٔ ساخت‌یافته"],
    ["status_updates", "گزارش وضعیت"]
  ] as const, ["analysis", "draft"]);
  form.append(dataGroup.wrapper, outputGroup.wrapper);
  if (prefill) {
    for (const item of dataGroup.inputs) item.input.checked = prefill.mandate.dataClasses.includes(item.value);
    for (const item of outputGroup.inputs) item.input.checked = prefill.mandate.allowedOutputs.includes(item.value);
  }

  const expiryLabel = element("label", "remote-a2a-label", "اعتبار mandate");
  const expirySelect = element("select", "remote-a2a-field");
  for (const [hours, label] of [[24, "۲۴ ساعت"], [72, "۳ روز"], [168, "۷ روز"]] as const) {
    const option = element("option");
    option.value = String(hours);
    option.textContent = label;
    expirySelect.append(option);
  }
  expiryLabel.append(expirySelect);
  form.append(expiryLabel);
  if (prefill) {
    const remainingHours = Math.max(1, Math.ceil((Date.parse(prefill.mandate.expiresAt) - Date.now()) / 3_600_000));
    expirySelect.value = String(remainingHours <= 24 ? 24 : remainingHours <= 72 ? 72 : 168);
  }

  const outputLimitLabel = element("label", "remote-a2a-label", "سقف متن خروجی (کاراکتر)");
  const outputLimitInput = element("input", "remote-a2a-field");
  outputLimitInput.type = "number";
  outputLimitInput.min = "500";
  outputLimitInput.max = "32000";
  outputLimitInput.step = "500";
  outputLimitInput.value = "12000";
  outputLimitInput.required = true;
  outputLimitLabel.append(outputLimitInput);
  form.append(outputLimitLabel);
  if (prefill) outputLimitInput.value = String(prefill.mandate.maxOutputCharacters);

  const sharingConfirm = element("label", "remote-a2a-consent");
  const sharingCheckbox = element("input");
  sharingCheckbox.type = "checkbox";
  sharingCheckbox.required = true;
  sharingConfirm.append(sharingCheckbox, element("span", "", "می‌دانم متن وظیفه برای ایجنت بیرونی ارسال می‌شود و این اشتراک‌گذاری را تأیید می‌کنم."));
  form.append(sharingConfirm);

  const mandateConfirm = element("label", "remote-a2a-consent");
  const mandateCheckbox = element("input");
  mandateCheckbox.type = "checkbox";
  mandateCheckbox.required = true;
  mandateConfirm.append(mandateCheckbox, element("span", "", "حدود اختیار، طبقه‌بندی داده و مهلت بالا را تأیید می‌کنم."));
  form.append(mandateConfirm);

  const policyNotice = element("p", "remote-a2a-policy-note",
    "محدودیت ثابت: ایجنت راه دور اجازهٔ پرداخت، انتقال دارایی، امضای قرارداد، ثبت دولتی، تراکنش بلاکچینی یا صدور رأی الزام‌آور ندارد. این محدودیت در TOMAN ثبت می‌شود، اما رفتار داخلی ایجنت خارجی را به‌تنهایی تضمین نمی‌کند.");
  const classificationNotice = element("p", "remote-a2a-policy-note",
    "طبقه‌بندی داده را شما اعلام می‌کنید؛ TOMAN در این نسخه متن وظیفه را با PII scanner یا طبقه‌بند محرمانگی به‌صورت خودکار اسکن نمی‌کند. فقط داده‌هایی را وارد کنید که واقعاً با دسته‌های انتخابی سازگارند.");
  form.append(policyNotice, classificationNotice);

  const actions = element("div", "notification-actions");
  const submit = element("button", "notification-action", "تأیید و واگذاری");
  submit.type = "submit";
  const close = element("button", "notification-action", "بستن");
  close.type = "button";
  close.addEventListener("click", () => { remoteTaskCreateForm.hidden = true; });
  actions.append(submit, close);
  form.append(actions);

  let reviewedMandate: {
    purpose: string;
    dataClasses: Array<"public" | "business_confidential" | "personal_data">;
    allowedOutputs: Array<"analysis" | "draft" | "structured_data" | "status_updates">;
    expiresAt: string;
    maxOutputCharacters: number;
  } | undefined;
  let reviewedAgentId = "";
  let reviewedTask = "";

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const dataClasses = dataGroup.inputs.filter((item) => item.input.checked).map((item) => item.value);
    const allowedOutputs = outputGroup.inputs.filter((item) => item.input.checked).map((item) => item.value);
    const maxOutputCharacters = Number(outputLimitInput.value);
    if (!dataClasses.length || !allowedOutputs.length) {
      form.append(element("p", "approval-error", "حداقل یک طبقه‌بندی داده و یک نوع خروجی مجاز انتخاب کنید."));
      return;
    }
    if (!Number.isInteger(maxOutputCharacters) || maxOutputCharacters < 500 || maxOutputCharacters > 32_000) {
      form.append(element("p", "approval-error", "سقف خروجی باید بین ۵۰۰ و ۳۲۰۰۰ کاراکتر باشد."));
      return;
    }
    if (submit.dataset.reviewReady !== "true") {
      const selectedAgent = availableAgents.find((candidate) => candidate.id === agentSelect.value);
      if (!selectedAgent) {
        form.append(element("p", "approval-error", "ایجنت مقصد دیگر در فهرست مجاز وجود ندارد."));
        return;
      }
      if (prefill && Date.parse(prefill.expiresAt) <= Date.now()) {
        form.append(element("p", "approval-error", "مهلت handoff منقضی شده است؛ از ChatGPT دوباره درخواست انتقال کنید."));
        return;
      }
      const mandate = {
        purpose: purposeInput.value.trim(),
        dataClasses,
        allowedOutputs,
        expiresAt: prefill
          ? prefill.mandate.expiresAt
          : new Date(Date.now() + Number(expirySelect.value) * 60 * 60_000).toISOString(),
        maxOutputCharacters
      };
      reviewedMandate = mandate;
      reviewedAgentId = agentSelect.value;
      reviewedTask = taskInput.value;
      const review = element("section", "remote-a2a-review");
      review.setAttribute("aria-live", "polite");
      review.append(element("strong", "", "بازبینی نهایی پیش از امضا"));
      review.append(element("p", "remote-a2a-meta", "مقصد: " + selectedAgent.name));
      review.append(element("p", "remote-a2a-meta", "نشانی مقصد: " + selectedAgent.baseUrl));
      review.append(element("p", "remote-a2a-meta", "هدف: " + mandate.purpose));
      review.append(element("p", "remote-a2a-meta", "داده‌های مجاز: " + dataClasses.join("، ")));
      review.append(element("p", "remote-a2a-meta", "خروجی‌های مجاز: " + allowedOutputs.join("، ")));
      review.append(element("p", "remote-a2a-meta", "اعتبار تا: " + new Date(mandate.expiresAt).toLocaleString("fa-IR")));
      review.append(element("p", "remote-a2a-meta", "حداکثر خروجی: " + maxOutputCharacters.toLocaleString("fa-IR") + " کاراکتر"));
      review.append(element("p", "remote-a2a-meta", "متن کامل وظیفه‌ای که ارسال و امضا می‌شود:"));
      const taskPreview = element("pre", "remote-a2a-task-preview", taskInput.value);
      taskPreview.style.whiteSpace = "pre-wrap";
      taskPreview.style.overflowWrap = "anywhere";
      review.append(taskPreview);
      review.append(element("p", "remote-a2a-policy-note",
        "با اقدام بعدی، مرورگر از کلید خصوصی محلی برای امضای همین متن و همین محدوده اختیار استفاده می‌کند و سپس درخواست را به مقصد می‌فرستد. کلید خصوصی از مرورگر خارج نمی‌شود."));
      form.querySelector(".remote-a2a-review")?.remove();
      form.append(review);
      submit.dataset.reviewReady = "true";
      submit.textContent = "تأیید نهایی، امضا و ارسال";
      const edit = element("button", "notification-action", "بازگشت و ویرایش");
      edit.type = "button";
      const reviewableFields: Array<HTMLInputElement | HTMLSelectElement> = [
        agentSelect, purposeInput, expirySelect, outputLimitInput,
        sharingCheckbox, mandateCheckbox,
        ...dataGroup.inputs.map((item) => item.input),
        ...outputGroup.inputs.map((item) => item.input)
      ];
      taskInput.disabled = true;
      reviewableFields.forEach((field) => { field.disabled = true; });
      edit.addEventListener("click", () => {
        review.remove();
        edit.remove();
        taskInput.disabled = false;
        reviewableFields.forEach((field) => {
          field.disabled = Boolean(prefill && field === agentSelect);
        });
        reviewedMandate = undefined;
        reviewedAgentId = "";
        reviewedTask = "";
        delete submit.dataset.reviewReady;
        submit.textContent = "بازبینی اختیار";
      });
      submit.before(edit);
      return;
    }
    submit.disabled = true;
    try {
      const signingStatus = await request<LocalA2AOwnerSigningKeyStatus>(
        "/v1/integrations/a2a/mandate-keys/active"
      );
      if (!signingStatus.configured || !signingStatus.keyId) {
        throw new Error("ابتدا باید کلید امضای مالک را در همین حساب ثبت کنید.");
      }
      const privateKey = await loadA2APrivateKey(signingStatus.keyId);
      if (!privateKey) {
        throw new Error("کلید خصوصی این حساب در این مرورگر پیدا نشد؛ بدون آن امکان امضای واگذاری وجود ندارد.");
      }
      const selectedAgent = availableAgents.find((candidate) => candidate.id === agentSelect.value);
      if (!selectedAgent) throw new Error("ایجنت مقصد دیگر در فهرست مجاز وجود ندارد.");
      const mandateNonce = crypto.randomUUID();
      const mandate = reviewedMandate;
      if (!mandate || reviewedAgentId !== agentSelect.value || reviewedTask !== taskInput.value) {
        throw new Error("جزئیات mandate پس از بازبینی تغییر کرده است؛ دوباره بازبینی کنید.");
      }
      const signed = await signA2ADelegation({
        privateKey,
        tenantId: signingStatus.tenantId,
        ownerId: signingStatus.ownerId,
        integrationId: reviewedAgentId,
        remoteAgentBaseUrl: selectedAgent.baseUrl,
        task: reviewedTask,
        mandateNonce,
        mandate
      });
      const result = await request<{ delegationId: string; remoteTaskId: string; pushNotifications: string }>(
        `/v1/integrations/a2a/${encodeURIComponent(agentSelect.value)}/tasks`,
        {
          method: "POST",
          body: JSON.stringify({
            task: reviewedTask,
            confirmExternalDataSharing: true,
            confirmMandate: true,
            mandate,
            mandateNonce,
            ownerSignature: { keyId: signingStatus.keyId, signature: signed.signature }
          })
        }
      );
      let handoffResultLinked = true;
      if (prefill) {
        try {
          await request<{ recorded: true; delegationId: string }>(
            `/v1/integrations/a2a/handoffs/${encodeURIComponent(prefill.handoffId)}/result`,
            { method: "POST", body: JSON.stringify({ delegationId: result.delegationId }) }
          );
        } catch {
          // The remote delegation already exists. Preserve its ID if correlation recording fails.
          handoffResultLinked = false;
        }
      }
      remoteTaskCreateForm.hidden = true;
      remoteTasksList.prepend(element("p", "approval-result",
        `واگذاری ثبت شد · شناسهٔ TOMAN: ${result.delegationId} · شناسهٔ راه دور: ${result.remoteTaskId} · Push: ${result.pushNotifications}`));
      if (!handoffResultLinked) {
        remoteTasksList.prepend(element("p", "approval-error",
          "واگذاری ثبت شده است، اما اتصال نتیجه به درخواست ChatGPT انجام نشد. شناسهٔ TOMAN را برای پیگیری نگه دارید."));
      }
      await refreshRemoteA2ATasks();
    } catch (error) {
      form.append(element("p", "approval-error", error instanceof Error ? error.message : "واگذاری به ایجنت بیرونی ناموفق بود."));
    } finally {
      submit.disabled = false;
    }
  });

  remoteTaskCreateForm.append(form);
}

async function refreshRemoteA2ATasks(): Promise<void> {
  const result = await request<RemoteA2ATaskList>("/v1/integrations/a2a/tasks?limit=50");
  remoteTasksButton.textContent = `ایجنت‌های همکار (${result.tasks.length.toLocaleString("fa-IR")})`;
  remoteTasksList.replaceChildren();
  if (!result.tasks.length) {
    remoteTasksList.append(element("p", "notification-empty", "هنوز تسکی به ایجنت راه دور واگذار نشده است."));
    return;
  }
  for (const task of result.tasks) {
    const card = element("article", "remote-a2a-item");
    const header = element("div", "notification-item-header");
    header.append(
      element("strong", "", task.remoteAgentName),
      element("time", "notification-date", new Date(task.updatedAt).toLocaleString("fa-IR"))
    );
    card.append(header);
    card.append(element("p", "remote-a2a-meta",
      `وضعیت: ${remoteA2AStateLabels[task.stateCategory] ?? task.state} · نوع پاسخ: ${task.resourceType === "task" ? "تسک پایدار" : "پاسخ یک‌باره"}`));
    card.append(element("p", "remote-a2a-meta",
      `شناسه پیگیری: ${task.remoteTaskId} · اتصال: ${task.integrationId}`));
    const acceptanceLabels: Record<NonNullable<RemoteA2ATask["counterpartyAcceptanceStatus"]>, string> = {
      accepted: "پذیرش دیجیتال مقصد تأیید شد",
      rejected: "mandate توسط مقصد رد شد",
      not_configured: "کلید پذیرش مقصد پین نشده",
      missing: "پاسخ امضاشده مقصد دریافت نشد",
      invalid: "امضای پذیرش مقصد نامعتبر است"
    };
    if (task.counterpartyAcceptanceStatus) {
      card.append(element("p",
        task.counterpartyAcceptanceStatus === "accepted" ? "remote-a2a-meta" : "approval-error",
        `وضعیت پذیرش مقصد: ${acceptanceLabels[task.counterpartyAcceptanceStatus]}${task.counterpartyAcceptanceRequired ? " · پذیرش اجباری" : " · پذیرش اختیاری"}`));
    }
    if (task.counterpartyAcceptance) {
      card.append(element("p", "remote-a2a-meta",
        `تصمیم امضاشده مقصد: ${task.counterpartyAcceptance.decision} · کلید ${task.counterpartyAcceptance.keyId.slice(0, 12)}… · ${new Date(task.counterpartyAcceptance.decidedAt).toLocaleString("fa-IR")}`));
    }
    if (task.agentCardVerification) {
      card.append(element("p", "remote-a2a-meta",
        `هویت Agent Card تأیید شد · ${task.agentCardVerification.algorithm} · کلید ${task.agentCardVerification.keyId.slice(0, 12)}…`));
    }
    if (task.callbackCredentialVersion !== undefined) {
      const credentialState = task.callbackCredentialStatus === "revoked" ? "ابطال شده" : "فعال";
      card.append(element("p", "remote-a2a-meta",
        `اعتبارنامه callback: نسخه ${task.callbackCredentialVersion} · ${credentialState}${task.callbackCredentialRotatedAt ? " · چرخش " + new Date(task.callbackCredentialRotatedAt).toLocaleString("fa-IR") : ""}`));
    }
    const dataLabels: Record<string, string> = {
      public: "عمومی", business_confidential: "محرمانه تجاری", personal_data: "اطلاعات شخصی"
    };
    const outputLabels: Record<string, string> = {
      analysis: "تحلیل", draft: "پیش‌نویس", structured_data: "داده ساخت‌یافته", status_updates: "گزارش وضعیت"
    };
    if (task.mandate) {
      card.append(element("p", "remote-a2a-meta",
        `هدف: ${task.mandate.purpose} · داده‌های مجاز: ${task.mandate.dataClasses.map((value) => dataLabels[value] ?? value).join("، ")}`));
      card.append(element("p", "remote-a2a-meta",
        `خروجی‌های مجاز: ${task.mandate.allowedOutputs.map((value) => outputLabels[value] ?? value).join("، ")} · پایان اختیار: ${new Date(task.mandate.expiresAt).toLocaleString("fa-IR")}`));
      if (task.mandateStatus === "expired") {
        card.append(element("p", "approval-error", "مهلت mandate تمام شده است؛ خروجی جدید مقصد دیگر پذیرفته نمی‌شود."));
      } else if (task.mandateStatus === "revoked") {
        card.append(element("p", "approval-error", `اختیار این واگذاری در TOMAN در ${task.revokedAt ? new Date(task.revokedAt).toLocaleString("fa-IR") : "زمان ثبت‌شده"} لغو شده است. این کار به‌تنهایی تسک مقصد را متوقف نمی‌کند.`));
      } else if (task.mandateSignature) {
        card.append(element("p", "remote-a2a-meta",
          `امضای مالک: ECDSA P-256 · کلید ${task.mandateSignature.keyId.slice(0, 12)}… · ${new Date(task.mandateSignature.signedAt).toLocaleString("fa-IR")}`));
      }
    } else {
      card.append(element("p", "remote-a2a-meta",
        "این واگذاری پیش از ثبت mandate جدید ایجاد شده است؛ محدودهٔ اختیار جدید برای آن ثبت نشده است."));
    }
    const pushLabels: Record<NonNullable<RemoteA2ATask["pushNotifications"]>, string> = {
      configured: "Push فعال",
      unsupported: "مقصد Push ندارد",
      not_configured: "فقط polling",
      failed: "تنظیم Push ناموفق",
      revoked: "callback با لغو mandate باطل شد"
    };
    card.append(element("p", "remote-a2a-meta",
      `دریافت وضعیت: ${pushLabels[task.pushNotifications ?? "not_configured"]} · سقف خروجی: ${task.mandate?.maxOutputCharacters.toLocaleString("fa-IR") ?? "قدیمی/تعریف‌نشده"} کاراکتر`));

    const output = element("div", "remote-a2a-output");
    output.append(element("strong", "", "آخرین خروجی مقصد"));
    if (task.outputText.length) {
      for (const value of task.outputText) output.append(element("p", "", value));
    } else {
      output.append(element("p", "", "هنوز خروجی متنی ثبت نشده است."));
    }
    output.append(element("small", "", "محتوای ایجنت بیرونی تأییدنشده و غیرقابل‌اعتماد است؛ تکمیل تسک اثبات مستقل اجرای اقدام واقعی نیست."));
    card.append(output);

    const actions = element("div", "notification-actions");
    if (task.mandateStatus === "owner_signed" && task.mandateDigest && task.mandateSignature) {
      const revokeMandate = element("button", "notification-action", "لغو اختیار امضاشده");
      revokeMandate.type = "button";
      revokeMandate.addEventListener("click", async () => {
        const confirmed = window.confirm(
          "این کار اختیار mandate را فوراً در TOMAN لغو می‌کند و callbackهای بعدی را رد می‌کند؛ اما الزاماً اجرای جاری را در سرویس مقصد متوقف نمی‌کند. آیا لغو اختیار را امضا و ثبت می‌کنید؟"
        );
        if (!confirmed) return;
        revokeMandate.disabled = true;
        try {
          const keyStatus = await request<LocalA2AOwnerSigningKeyStatus>(
            "/v1/integrations/a2a/mandate-keys/active"
          );
          if (!keyStatus.configured || !keyStatus.keyId || keyStatus.keyId !== task.mandateSignature!.keyId) {
            throw new Error("کلید خصوصی متناظر با امضای این mandate در این مرورگر در دسترس نیست.");
          }
          const privateKey = await loadA2APrivateKey(keyStatus.keyId);
          if (!privateKey) throw new Error("کلید خصوصی مالک در این مرورگر پیدا نشد.");
          const revokedAt = new Date().toISOString();
          const message = createA2ARevocationMessage({
            tenantId: task.tenantId,
            ownerId: task.ownerId,
            delegationId: task.id,
            mandateDigest: task.mandateDigest!,
            revokedAt
          });
          const signature = await signA2AMessage(privateKey, message);
          await request(
            `/v1/integrations/a2a/tasks/${encodeURIComponent(task.id)}/revoke-mandate`,
            {
              method: "POST",
              body: JSON.stringify({
                keyId: keyStatus.keyId,
                signature,
                revokedAt,
                confirmMandateRevocation: true
              })
            }
          );
          await refreshRemoteA2ATasks();
        } catch (error) {
          card.append(element("p", "approval-error", error instanceof Error ? error.message : "لغو اختیار امضاشده ناموفق بود."));
          revokeMandate.disabled = false;
        }
      });
      actions.append(revokeMandate);
    }
    if (task.resourceType === "task") {
      const refresh = element("button", "notification-action", "دریافت آخرین وضعیت از مقصد");
      refresh.type = "button";
      refresh.addEventListener("click", async () => {
        refresh.disabled = true;
        try {
          const updated = await request<{ task: RemoteA2ATask }>(
            `/v1/integrations/a2a/tasks/${encodeURIComponent(task.id)}/refresh`,
            { method: "POST", body: JSON.stringify({}) }
          );
          refresh.textContent = remoteA2AStateLabels[updated.task.stateCategory] ?? updated.task.state;
          await refreshRemoteA2ATasks();
        } catch (error) {
          card.append(element("p", "approval-error", error instanceof Error ? error.message : "به‌روزرسانی وضعیت راه دور ناموفق بود."));
          refresh.disabled = false;
        }
      });
      actions.append(refresh);

      if (["submitted", "working", "input_required"].includes(task.stateCategory)) {
        const cancel = element("button", "notification-action", "درخواست لغو در مقصد");
        cancel.type = "button";
        cancel.addEventListener("click", async () => {
          const confirmed = window.confirm("این درخواست به سرویس بیرونی ارسال می‌شود. آیا لغو تسک راه دور را تأیید می‌کنید؟");
          if (!confirmed) return;
          cancel.disabled = true;
          try {
            await request(
              `/v1/integrations/a2a/tasks/${encodeURIComponent(task.id)}/cancel`,
              { method: "POST", body: JSON.stringify({ confirmRemoteCancellation: true }) }
            );
            await refreshRemoteA2ATasks();
          } catch (error) {
            card.append(element("p", "approval-error", error instanceof Error ? error.message : "درخواست لغو ناموفق بود."));
            cancel.disabled = false;
          }
        });
        actions.append(cancel);
      }
    }
    card.append(actions);
    remoteTasksList.append(card);
  }
}

remoteOwnerKeyButton.addEventListener("click", async () => {
  remoteOwnerKeyButton.disabled = true;
  remoteOwnerKeyButton.textContent = "در حال ایجاد کلید…";
  try {
    await setupA2AOwnerSigningKey();
    await refreshA2AOwnerKeyControls();
  } catch (error) {
    remoteTasksList.prepend(element("p", "approval-error",
      error instanceof Error ? error.message : "راه‌اندازی کلید امضای مالک ناموفق بود."));
    await refreshA2AOwnerKeyControls().catch(() => undefined);
  } finally {
    if (!remoteOwnerKeyButton.disabled) remoteOwnerKeyButton.textContent = "راه‌اندازی کلید امضای مالک";
  }
});

remoteRotateOwnerKeyButton.addEventListener("click", async () => {
  remoteRotateOwnerKeyButton.disabled = true;
  remoteRotateOwnerKeyButton.textContent = "در حال چرخش کلید…";
  try {
    await rotateA2AOwnerSigningKeyInBrowser();
  } catch (error) {
    remoteTasksList.prepend(element("p", "approval-error",
      error instanceof Error ? error.message : "چرخش کلید امضای مالک ناموفق بود."));
  } finally {
    await refreshA2AOwnerKeyControls().catch(() => undefined);
  }
});

remoteTaskCreateButton.addEventListener("click", async () => {
  remoteTaskCreateButton.disabled = true;
  try {
    await openRemoteA2ACreationForm();
  } catch (error) {
    remoteTaskCreateForm.hidden = false;
    remoteTaskCreateForm.replaceChildren(element("p", "approval-error",
      error instanceof Error ? error.message : "خواندن فهرست ایجنت‌های همکار ناموفق بود."));
  } finally {
    remoteTaskCreateButton.disabled = false;
  }
});

async function openRemoteA2APanel(): Promise<void> {
  remoteTasksPanel.hidden = false;
  remoteTasksButton.setAttribute("aria-expanded", "true");
  await refreshRemoteA2ATasks();
}

remoteTasksButton.addEventListener("click", async () => {
  const next = remoteTasksPanel.hidden;
  remoteTasksPanel.hidden = !next;
  remoteTasksButton.setAttribute("aria-expanded", String(next));
  if (next) {
    try {
      await refreshRemoteA2ATasks();
    } catch (error) {
      remoteTasksList.replaceChildren(element("p", "approval-error",
        error instanceof Error ? error.message : "بارگذاری واگذاری‌های راه دور ناموفق بود."));
    }
  }
});

async function processA2AOwnerPortalHandoff(): Promise<void> {
  if (!window.location.hash.startsWith("#a2a")) return;
  const hash = window.location.hash;
  const queryIndex = hash.indexOf("?");
  const handoffToken = queryIndex >= 0
    ? new URLSearchParams(hash.slice(queryIndex + 1)).get("handoff")
    : null;
  // Keep the one-time token in the fragment if the user still needs to authenticate.
  if (handoffToken) await getToken();
  // Remove it from browser history before sending it in the authenticated API request.
  if (handoffToken) history.replaceState(null, "", window.location.pathname + window.location.search);
  await openRemoteA2APanel();
  if (!handoffToken) return;
  const payload = await request<A2ADelegationHandoffPayload>(
    "/v1/integrations/a2a/handoffs/consume",
    { method: "POST", body: JSON.stringify({ handoffToken }) }
  );
  await openRemoteA2ACreationForm(payload);
  remoteTasksList.prepend(element("p", "approval-result",
    "پیش‌نویس امن از ChatGPT دریافت شد. هنوز هیچ امضا یا واگذاری انجام نشده است؛ متن و محدوده اختیار را بررسی کنید."));
}

window.addEventListener("hashchange", () => {
  if (window.location.hash.startsWith("#a2a")) {
    void processA2AOwnerPortalHandoff().catch((error) => {
      remoteTasksList.replaceChildren(element("p", "approval-error",
        error instanceof Error ? error.message : "بازکردن یا دریافت handoff امن A2A ناموفق بود."));
    });
  }
});

notificationButton.addEventListener("click", async () => {
  const next = notificationPanel.hidden;
  notificationPanel.hidden = !next;
  notificationButton.setAttribute("aria-expanded", String(next));
  if (next) {
    try {
      await refreshNotifications();
    } catch (error) {
      notificationList.replaceChildren(element("p", "approval-error",
        error instanceof Error ? error.message : "بارگذاری اعلان‌ها ناموفق بود."));
    }
  }
});

async function streamAgentChat(
  input: { message: string; conversationId?: string; attachmentIds?: string[] },
  onDelta: (text: string) => void
): Promise<AgentChatResponse> {
  if (!apiBaseUrl) throw new Error("نشانی API ایجنت در تنظیمات محیط میزبان تعریف نشده است.");
  const token = await getToken();
  const response = await fetch(apiBaseUrl + "/v1/agent/chat/stream", {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      accept: "text/event-stream",
      "content-type": "application/json"
    },
    body: JSON.stringify(input),
    cache: "no-store"
  });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => ({}));
    const reason = body && typeof body === "object" && "error" in body && typeof body.error === "string"
      ? body.error : "HTTP_" + response.status;
    throw new Error(reason);
  }
  if (!response.body) throw new Error("AGENT_STREAM_BODY_MISSING");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let receivedBytes = 0;
  let result: AgentChatResponse | undefined;
  const maxBytes = 8 * 1024 * 1024;

  const consumeFrame = (frame: string): void => {
    let event = "message";
    const data: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    if (!data.length) return;
    let payload: unknown;
    try {
      payload = JSON.parse(data.join("\n"));
    } catch {
      throw new Error("AGENT_STREAM_INVALID_EVENT");
    }
    if (!payload || typeof payload !== "object") return;
    if (event === "delta" && "text" in payload && typeof payload.text === "string") {
      onDelta(payload.text);
    } else if (event === "complete") {
      result = payload as AgentChatResponse;
    } else if (event === "error") {
      const code = "error" in payload && typeof payload.error === "string" ? payload.error : "AGENT_STREAM_FAILED";
      throw new Error(code);
    }
  };

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      receivedBytes += chunk.value.byteLength;
      if (receivedBytes > maxBytes) throw new Error("AGENT_STREAM_TOO_LARGE");
      buffer += decoder.decode(chunk.value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        consumeFrame(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) consumeFrame(buffer);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (!result) throw new Error("AGENT_STREAM_INCOMPLETE");
  return result;
}

function setBusy(next: boolean): void {
  busy = next;
  send.disabled = next;
  input.disabled = next;
  attachmentButton.disabled = next;
  attachmentPicker.disabled = next;
  send.textContent = next ? "…" : "↑";
  composer.classList.toggle("is-busy", next);
}

async function sendMessage(): Promise<void> {
  const typedMessage = input.value.trim();
  if ((!typedMessage && selectedAttachments.length === 0) || busy) return;
  const message = typedMessage || "لطفاً فایل‌های پیوست‌شده را بررسی و نکات مهم را استخراج کن.";
  const attachmentIds = selectedAttachments.map((item) => item.id);
  if (!conversationId && attachmentIds.length) {
    conversationId = crypto.randomUUID();
    sessionStorage.setItem(storageKey, conversationId);
  }
  input.value = "";
  appendMessage("user", message + (selectedAttachments.length ? "\n\nپیوست‌ها: " + selectedAttachments.map((item) => item.fileName).join("، ") : ""));
  setBusy(true);
  const loading = element("div", "assistant-thinking");
  loading.append(element("span", "thinking-dots"), element("span", "", "در حال تحلیل درخواست و انتخاب ابزارهای مجاز…"));
  transcript.append(loading);
  transcript.hidden = false;
  welcome.hidden = true;

  const liveMessage: { row: HTMLElement | null; bubble: HTMLElement | null } = { row: null, bubble: null };
  try {
    const result = await streamAgentChat({
      message,
      ...(conversationId ? { conversationId } : {}),
      ...(attachmentIds.length ? { attachmentIds } : {})
    }, (delta) => {
      if (loading.isConnected) loading.remove();
      if (!liveMessage.row) {
        appendMessage("assistant", "");
        liveMessage.row = transcript.lastElementChild as HTMLElement | null;
        liveMessage.bubble = liveMessage.row?.querySelector(".message-text") as HTMLElement | null;
      }
      liveMessage.bubble?.append(document.createTextNode(delta));
      content.scrollTop = content.scrollHeight;
    });

    conversationId = result.conversationId;
    sessionStorage.setItem(storageKey, conversationId);
    loading.remove();
    liveMessage.row?.remove();
    appendMessage("assistant", result.message, result.citations, result.specialistAgents);
    appendApprovals(result.pendingApprovals);
    appendSpecialistReports(result.specialistReports ?? []);
    appendArtifacts(result.artifacts ?? []);
    appendWorkflowPlans(result.toolResults ?? []);
    void refreshNotifications().catch(() => undefined);
    selectedAttachments = [];
    renderAttachmentPanel();
  } catch (error) {
    loading.remove();
    liveMessage.row?.remove();
    const detail = error instanceof Error ? error.message : "خطای نامشخص";
    appendMessage("assistant", "انجام درخواست ناموفق بود: " + detail + "\nوضعیت یا اطلاعات شما در سامانه تغییر داده نشده است.");
  } finally {
    setBusy(false);
    input.focus();
  }
}

async function decideApproval(id: string, toolName: string, approved: boolean, card: HTMLElement, approve: HTMLButtonElement, reject: HTMLButtonElement): Promise<void> {
  approve.disabled = reject.disabled = true;
  try {
    const result = await request<{ approval: AgentApproval; execution?: string }>(
      `/v1/approvals/${encodeURIComponent(id)}/${approved ? "approve" : "reject"}`,
      { method: "POST", body: JSON.stringify({}) }
    );
    card.append(element("div", "approval-result", approved
      ? "تأیید ثبت شد؛ اقدام بیرونی هنوز اجرا نشده است."
      : "درخواست رد شد."));
    approve.remove();
    reject.remove();
    if (approved && result.execution === "not_executed") {
      const dispatch = element("button", "approval-approve", "ارسال جداگانه به دروازه اجرا");
      dispatch.type = "button";
      dispatch.addEventListener("click", async () => {
        dispatch.disabled = true;
        dispatch.textContent = "در حال ثبت در صف اجرا…";
        try {
          const queued = await request<{
            job: { id: string; status: string; attempts: number; maxAttempts: number };
            execution: string;
          }>(`/v1/approvals/${encodeURIComponent(id)}/dispatch`, {
            method: "POST",
            body: JSON.stringify({})
          });
          dispatch.remove();
          const jobRow = element("div", "approval-result",
            `درخواست در صف ثبت شد · شناسه: ${queued.job.id} · وضعیت: ${queued.job.status}`);
          card.append(jobRow);
          const refresh = element("button", "workflow-activate", "به‌روزرسانی وضعیت اجرا");
          refresh.type = "button";
          refresh.addEventListener("click", async () => {
            refresh.disabled = true;
            try {
              const latest = await request<{ job: { status: string; attempts: number; errorCode?: string; result?: unknown } }>(
                `/v1/execution/jobs/${encodeURIComponent(queued.job.id)}`
              );
              const job = latest.job;
              jobRow.textContent = `وضعیت اجرا: ${job.status} · تلاش: ${job.attempts}${job.errorCode ? " · خطا: " + job.errorCode : ""}`;
              if (job.status === "succeeded") refresh.remove();
            } catch (error) {
              jobRow.textContent = error instanceof Error ? error.message : "خواندن وضعیت ناموفق بود.";
            } finally {
              refresh.disabled = false;
            }
          });
          card.append(refresh);
        } catch (error) {
          dispatch.disabled = false;
          dispatch.textContent = "تلاش دوباره برای ارسال به صف";
          card.append(element("div", "approval-error",
            error instanceof Error ? error.message : "دروازه اجرا درخواست را نپذیرفت."));
        }
      });
      card.append(dispatch);
      card.append(element("div", "workflow-note",
        "این دکمه فقط Job را به Worker سروریِ ثبت‌شده می‌سپارد. اگر آداپتور اجرایی یا Worker فعال نباشد، درخواست رد می‌شود."));
    }
  } catch (error) {
    card.append(element("div", "approval-error", error instanceof Error ? error.message : "تأیید ناموفق بود."));
    approve.disabled = reject.disabled = false;
  }
}

attachmentPicker.addEventListener("change", async () => {
  const files = Array.from(attachmentPicker.files ?? []);
  attachmentPicker.value = "";
  attachmentButton.disabled = true;
  try {
    for (const file of files) {
      await uploadAttachment(file);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : "بارگذاری فایل ناموفق بود.";
    appendMessage("assistant", `بارگذاری پیوست کامل نشد: ${detail}`);
  } finally {
    attachmentButton.disabled = false;
    input.focus();
  }
});

composer.addEventListener("submit", (event) => {
  event.preventDefault();
  void sendMessage();
});
input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    void sendMessage();
  }
});
newChat.addEventListener("click", () => {
  conversationId = "";
  sessionStorage.removeItem(storageKey);
  transcript.replaceChildren();
  transcript.hidden = true;
  welcome.hidden = false;
  selectedAttachments = [];
  attachmentPicker.value = "";
  renderAttachmentPanel();
  input.value = "";
  input.focus();
});

if (apiBaseUrl && auth?.getAccessToken) {
  if (window.location.hash.startsWith("#a2a")) {
    void processA2AOwnerPortalHandoff().catch((error) => {
      remoteTasksList.replaceChildren(element("p", "approval-error",
        error instanceof Error ? error.message : "بازکردن یا دریافت handoff امن A2A ناموفق بود."));
    });
  }
  void refreshNotifications().catch(() => undefined);
  void refreshRemoteA2ATasks().catch((error) => {
    if (error instanceof Error && error.message.startsWith("INSUFFICIENT_SCOPE")) {
      remoteTasksButton.hidden = true;
    }
  });
  void request<{ agents: RemoteA2AAgent[] }>("/v1/integrations/a2a")
    .then(({ agents }) => { remoteTaskCreateButton.hidden = !agents.some((agent) => agent.enabled); })
    .catch(() => { remoteTaskCreateButton.hidden = true; });
  void refreshA2AOwnerKeyControls().catch((error) => {
    remoteOwnerKeyButton.hidden = true;
    remoteTaskCreateButton.disabled = true;
    remoteTasksList.prepend(element("p", "approval-error",
      error instanceof Error ? error.message : "بررسی کلید امضای مالک ناموفق بود."));
  });
}

if (!apiBaseUrl || !auth?.getAccessToken) {
  connectionWarning.hidden = false;
  connectionWarning.textContent = "تنظیم اتصال کامل نیست: میزبان باید apiBaseUrl و سرویس getAccessToken را تزریق کند. توکن در این صفحه ذخیره نمی‌شود.";
  send.disabled = true;
}
