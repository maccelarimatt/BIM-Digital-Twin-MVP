/**
 * Lab assistant chat widget.
 *
 * A floating button on every page opens a small chat panel. Messages go
 * to /api/assistant/chat (pysim/assistant.py), which adds a guide to the
 * site and a live snapshot of the lab before asking a hosted open-weight
 * model; the API key never reaches the browser. The assistant only reads
 * and explains: it cannot switch plugs or change settings.
 *
 * The header says whether the assistant is online (the Pi can reach the AI
 * service) before anyone types; while offline, sending is disabled and the
 * reason is shown above the message box. The status is re-checked every
 * 30 s while the panel is open.
 *
 * The conversation lives in memory for this tab only. Replies are model
 * output, so they are escaped and only a small subset of Markdown (bold,
 * inline code, lists, paragraphs) is turned into HTML.
 */

import { api } from "./plugsClient";
import { currentRoute, type Route } from "./router";

interface AssistantStatus {
  /** Configured with an API key (or a local model). */
  available: boolean;
  /** The AI service answered the Pi's last check. Absent from servers
   * that predate the check, which are then treated as online. */
  online?: boolean;
  model: string;
  provider: string;
  error: string | null;
}

interface Message {
  role: "user" | "assistant";
  content: string;
}

const PAGE_NAMES: Record<Route, string> = {
  overview: "Overview",
  assets: "Assets",
  plugs: "Smart Plugs",
  twin: "Digital Twin",
  sensing: "VLC Sensing",
  room: "VLC Digital Twin",
};

const SUGGESTIONS = [
  "How is the lab doing right now?",
  "Is anything offline or drawing too much power?",
  "How do I add a new smart plug?",
  "How do I split a station into its instruments?",
  "Why is the sensor showing no data?",
];

/** Turns sent per request; matches MAX_MESSAGES in pysim/assistant.py. */
const HISTORY_SENT = 12;
/** How often the open panel re-checks whether the assistant is online. */
const STATUS_POLL_MS = 30_000;

export function mountAssistant(host: HTMLElement): void {
  const history: Message[] = [];
  let busy = false;
  let online = false;
  let statusTimer: number | undefined;

  host.id = "assistant";
  host.innerHTML = `
    <button class="assistant-launch" type="button" aria-expanded="false" aria-controls="assistant-panel"
            aria-label="Ask the lab assistant">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H8l-4 4z"/></svg>
      <span>Ask the assistant</span>
    </button>
    <section class="assistant-panel" id="assistant-panel" role="dialog" aria-label="Lab assistant" hidden>
      <header class="assistant-head">
        <div>
          <strong>Lab assistant</strong>
          <span class="assistant-sub">
            <span class="assistant-state" data-state="checking" role="status">
              <span class="assistant-state-dot" aria-hidden="true"></span>
              <span class="assistant-state-text">Checking…</span>
            </span>
            <span class="assistant-model"></span>
          </span>
        </div>
        <button class="link-btn" type="button" data-action="clear" title="Start a new conversation">New chat</button>
        <button class="assistant-close" type="button" data-action="close" aria-label="Close the assistant">×</button>
      </header>
      <div class="assistant-log" aria-live="polite"></div>
      <div class="assistant-offline" hidden>
        <span class="assistant-offline-text"></span>
        <button class="link-btn" type="button" data-action="recheck">Check again</button>
      </div>
      <form class="assistant-form">
        <textarea rows="1" maxlength="2000" placeholder="Ask a question…"
                  aria-label="Message the lab assistant"></textarea>
        <button class="btn btn-primary" type="submit">Send</button>
      </form>
    </section>
  `;

  const launch = host.querySelector<HTMLButtonElement>(".assistant-launch")!;
  const panel = host.querySelector<HTMLElement>(".assistant-panel")!;
  const state = host.querySelector<HTMLElement>(".assistant-state")!;
  const stateText = host.querySelector<HTMLElement>(".assistant-state-text")!;
  const modelText = host.querySelector<HTMLElement>(".assistant-model")!;
  const offline = host.querySelector<HTMLElement>(".assistant-offline")!;
  const offlineText = host.querySelector<HTMLElement>(".assistant-offline-text")!;
  const log = host.querySelector<HTMLElement>(".assistant-log")!;
  const form = host.querySelector<HTMLFormElement>(".assistant-form")!;
  const input = form.querySelector<HTMLTextAreaElement>("textarea")!;
  const send = form.querySelector<HTMLButtonElement>("button")!;

  const setOpen = (open: boolean) => {
    panel.hidden = !open;
    launch.hidden = open;
    launch.setAttribute("aria-expanded", String(open));
    window.clearInterval(statusTimer);
    statusTimer = undefined;
    if (open) {
      if (!history.length) renderEmpty();
      void refreshStatus();
      statusTimer = window.setInterval(() => {
        if (!document.hidden) void refreshStatus();
      }, STATUS_POLL_MS);
      input.focus();
    } else {
      launch.focus();
    }
  };

  /** Show online/offline in the header and allow sending only when online. */
  function setState(next: "checking" | "online" | "offline", problem: string | null = null): void {
    online = next === "online";
    state.dataset.state = next;
    stateText.textContent = next === "checking" ? "Checking…" : online ? "Online" : "Offline";
    offline.hidden = next !== "offline";
    offlineText.textContent = problem ?? "";
    input.disabled = next === "offline";
    input.placeholder = next === "offline" ? "The assistant is offline" : "Ask a question…";
    send.disabled = busy || !online;
    log.querySelectorAll<HTMLButtonElement>(".assistant-chip").forEach((c) => (c.disabled = !online));
  }

  async function refreshStatus(fresh = false): Promise<void> {
    if (fresh) setState("checking");
    try {
      const s = await api<AssistantStatus>("GET", `/api/assistant${fresh ? "?fresh=1" : ""}`);
      modelText.textContent = s.available ? `${s.model} · ${s.provider}` : "Not set up yet";
      if (!s.available) setState("offline", s.error ?? "The assistant is not configured.");
      else if (s.online === false) setState("offline", s.error ?? "The AI service cannot be reached.");
      else setState("online");
    } catch {
      modelText.textContent = "";
      setState("offline", "This server has no assistant. Start the site with ./run.sh --no-docker.");
    }
  }

  function renderEmpty(): void {
    log.innerHTML = `
      <div class="assistant-msg assistant-msg-bot">
        <p>Hi! I can tell you how the lab is doing, using live readings from the
           sensor and smart plugs, and explain how to do things on this site.</p>
      </div>
      <div class="assistant-suggestions">
        ${SUGGESTIONS.map((q) => `<button class="assistant-chip" type="button"
          ${online ? "" : "disabled"}>${escapeHtml(q)}</button>`).join("")}
      </div>
    `;
  }

  function append(role: Message["role"] | "error" | "pending", text: string): HTMLElement {
    log.querySelector(".assistant-suggestions")?.remove();
    const el = document.createElement("div");
    el.className = `assistant-msg assistant-msg-${role === "user" ? "user" : role === "error" ? "error" : "bot"}`;
    if (role === "pending") {
      el.classList.add("assistant-pending");
      el.innerHTML = `<span></span><span></span><span></span><span class="sr-only">Thinking</span>`;
    } else {
      el.innerHTML = role === "assistant" ? renderMarkdown(text) : `<p>${escapeHtml(text)}</p>`;
    }
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }

  async function ask(question: string): Promise<void> {
    question = question.trim();
    if (!question || busy || !online) return;
    busy = true;
    send.disabled = true;
    input.value = "";
    autosize();
    history.push({ role: "user", content: question });
    append("user", question);
    const pending = append("pending", "");
    try {
      const { reply } = await api<{ reply: string }>("POST", "/api/assistant/chat", {
        messages: history.slice(-HISTORY_SENT),
        page: PAGE_NAMES[currentRoute()],
      });
      pending.remove();
      history.push({ role: "assistant", content: reply });
      append("assistant", reply);
    } catch (err) {
      pending.remove();
      // Drop the unanswered question so a retry does not send it twice.
      history.pop();
      append("error", (err as Error).message);
      // The failure may mean the AI service just went offline.
      void refreshStatus();
    } finally {
      busy = false;
      send.disabled = !online;
      input.focus();
    }
  }

  function autosize(): void {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
  }

  launch.addEventListener("click", () => setOpen(true));
  host.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const action = target.closest<HTMLElement>("[data-action]")?.dataset.action;
    if (action === "close") setOpen(false);
    if (action === "clear") {
      history.length = 0;
      renderEmpty();
      void refreshStatus();
    }
    if (action === "recheck") void refreshStatus(true);
    const chip = target.closest<HTMLButtonElement>(".assistant-chip");
    if (chip) void ask(chip.textContent ?? "");
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void ask(input.value);
  });
  input.addEventListener("input", autosize);
  input.addEventListener("keydown", (e) => {
    // Enter sends; Shift+Enter adds a line.
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void ask(input.value);
    }
  });
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Escape") setOpen(false);
  });
}

// ---------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;");
}

function inline(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

/** Paragraphs, bulleted and numbered lists, bold and inline code. */
function renderMarkdown(text: string): string {
  const out: string[] = [];
  let list: "ul" | "ol" | null = null;
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const bullet = /^[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      const kind = bullet ? "ul" : "ol";
      if (list !== kind) {
        closeList();
        out.push(`<${kind}>`);
        list = kind;
      }
      out.push(`<li>${inline((bullet ?? numbered)![1])}</li>`);
    } else if (!line) {
      closeList();
    } else {
      closeList();
      out.push(`<p>${inline(line.replace(/^#+\s*/, ""))}</p>`);
    }
  }
  closeList();
  return out.join("");
}
