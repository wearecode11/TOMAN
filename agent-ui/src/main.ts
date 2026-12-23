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
type SpecialistReport = {
  agentId: string;
  name: string;
  summary: string;
  status: "completed" | "unavailable";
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
};

const apiBaseUrl = (window.TOMAN_AGENT_CONFIG?.apiBaseUrl ?? "").replace(/\/$/, "");
const productName = window.TOMAN_AGENT_CONFIG?.productName ?? "TOMAN AI";
const auth = window.TOMAN_AGENT_AUTH;
const storageKey = "toman-agent-conversation";
let conversationId = sessionStorage.getItem(storageKey) ?? "";
let busy = false;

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
topbar.append(mobileBrand, modelPill, topRight);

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
const composerBottom = element("div", "composer-bottom");
const composerHint = element("span", "composer-hint", "Enter برای ارسال · Shift + Enter برای خط جدید");
const send = element("button", "send-button", "↑");
send.type = "submit";
send.setAttribute("aria-label", "ارسال پیام");
composerBottom.append(composerHint, send);
composer.append(input, composerBottom);
const composerNote = element("div", "composer-note", "اقدامات بیرونی و الزام‌آور پیش از اجرا به تأیید و اختیار قانونی نیاز دارند.");
composerArea.append(composer, composerNote);

const connectionWarning = element("div", "connection-warning");
connectionWarning.hidden = true;

content.append(welcome, transcript);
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
    approve.addEventListener("click", () => decideApproval(approval.id, true, card, approve, reject));
    reject.addEventListener("click", () => decideApproval(approval.id, false, card, approve, reject));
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

function setBusy(next: boolean): void {
  busy = next;
  send.disabled = next;
  input.disabled = next;
  send.textContent = next ? "…" : "↑";
  composer.classList.toggle("is-busy", next);
}

async function sendMessage(): Promise<void> {
  const message = input.value.trim();
  if (!message || busy) return;
  input.value = "";
  appendMessage("user", message);
  setBusy(true);
  const loading = element("div", "assistant-thinking");
  loading.append(element("span", "thinking-dots"), element("span", "", "در حال تحلیل درخواست و انتخاب ابزارهای مجاز…"));
  transcript.append(loading);
  transcript.hidden = false;
  welcome.hidden = true;
  try {
    const result = await request<AgentChatResponse>("/v1/agent/chat", {
      method: "POST",
      body: JSON.stringify({ message, ...(conversationId ? { conversationId } : {}) })
    });
    conversationId = result.conversationId;
    sessionStorage.setItem(storageKey, conversationId);
    loading.remove();
    appendMessage("assistant", result.message, result.citations, result.specialistAgents);
    appendApprovals(result.pendingApprovals);
    appendSpecialistReports(result.specialistReports ?? []);
    appendArtifacts(result.artifacts ?? []);
  } catch (error) {
    loading.remove();
    const message = error instanceof Error ? error.message : "خطای نامشخص";
    appendMessage("assistant", `انجام درخواست ناموفق بود: ${message}\nوضعیت یا اطلاعات شما در سامانه تغییر داده نشده است.`);
  } finally {
    setBusy(false);
    input.focus();
  }
}

async function decideApproval(id: string, approved: boolean, card: HTMLElement, approve: HTMLButtonElement, reject: HTMLButtonElement): Promise<void> {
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
    if (approved && result.execution !== "not_executed") {
      card.append(element("div", "approval-result", "برای اجرا به تأیید سرویس مجاز و فرایند امضای مستقل نیاز است."));
    }
  } catch (error) {
    card.append(element("div", "approval-error", error instanceof Error ? error.message : "تأیید ناموفق بود."));
    approve.disabled = reject.disabled = false;
  }
}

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
  input.value = "";
  input.focus();
});

if (!apiBaseUrl || !auth?.getAccessToken) {
  connectionWarning.hidden = false;
  connectionWarning.textContent = "تنظیم اتصال کامل نیست: میزبان باید apiBaseUrl و سرویس getAccessToken را تزریق کند. توکن در این صفحه ذخیره نمی‌شود.";
  send.disabled = true;
}
