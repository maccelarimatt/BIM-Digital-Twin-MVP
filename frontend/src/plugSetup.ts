/**
 * Adding a smart plug: the "Add a plug" and "Setup progress" cards of the
 * Assets & Plugs page.
 *
 * Onboarding runs as a server job (pysim/plugs.py) because joining a
 * plug's setup network pauses the hotspot for about a minute -- a phone
 * browsing over the hotspot loses the page meanwhile, so job polling simply
 * retries until the server is back. Names and errors come from devices or
 * the server, so they are escaped before reaching innerHTML.
 */

import { api, latestPlugs, onPlugs, refreshPlugs } from "./plugsClient";

interface SetupNetwork { ssid: string; signal: number; id: string; channel: string; }
interface Unconfigured { ip: string; name: string; topic: string | null; mac: string | null; mqtt_host: string | null; }

interface Job {
  id: string;
  state: "running" | "done" | "error";
  steps: { text: string; done: boolean }[];
  error: string | null;
  topic: string | null;
}

const JOB_POLL_MS = 1500;

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]!);
}

export function plugSetupHtml(): string {
  return `
      <div class="grid-2">
        <section class="card">
          <header class="card-header">
            <div>
              <h3>Add a plug</h3>
              <div class="card-sub">Find plugs in setup mode or waiting on the hotspot</div>
            </div>
            <button class="btn btn-primary" id="plugs-scan">Scan for plugs</button>
          </header>
          <div class="plug-setup" id="plugs-found">
            <p class="plug-hint">
              Plug a new Tasmota plug in and switch it on. It opens a setup
              network named <code>tasmota-XXXXXX-NNNN</code>. Press
              <strong>Scan for plugs</strong> and it will appear here.
            </p>
          </div>
        </section>

        <section class="card">
          <header class="card-header">
            <div>
              <h3>Setup progress</h3>
              <div class="card-sub" id="plugs-job-sub">No setup running</div>
            </div>
            <span class="pill pill-neutral" id="plugs-job-pill">Idle</span>
          </header>
          <div class="plug-setup">
            <ol class="job-steps" id="plugs-job-steps"></ol>
            <details class="plug-manual" id="plugs-manual">
              <summary>Set a plug up by hand instead</summary>
              <ol>
                <li>On a phone, join the plug's <code>tasmota-…</code> Wi-Fi network.</li>
                <li>Open <code>http://192.168.4.1</code>, choose the Wi-Fi network below, enter its password and save.</li>
                <li>Come back here and press <strong>Scan for plugs</strong>. The plug is listed as waiting on the hotspot, so you can initialise it.</li>
              </ol>
              <dl class="hw-list" id="plugs-hotspot"></dl>
            </details>
          </div>
        </section>
      </div>`;
}

/** Wire the cards plugSetupHtml() put inside `root`. */
export function installPlugSetup(root: HTMLElement): void {
  root.querySelector("#plugs-scan")!.addEventListener("click", () => void scan(root));
  root.querySelector("#plugs-found")!.addEventListener("click", (e) => void onFoundClick(root, e));
  onPlugs((s) => {
    root.querySelector<HTMLElement>("#plugs-hotspot")!.innerHTML = s?.hotspot.ssid
      ? `<dt>Wi-Fi</dt><dd>${esc(s.hotspot.ssid)}</dd><dt>Password</dt><dd>${esc(s.hotspot.password)}</dd>`
      : "<dt>Hotspot</dt><dd>Not running</dd>";
  });
}

// ---------------------------------------------------------------------
// Discovery + onboarding
// ---------------------------------------------------------------------

async function scan(root: HTMLElement): Promise<void> {
  const btn = root.querySelector<HTMLButtonElement>("#plugs-scan")!;
  const host = root.querySelector<HTMLElement>("#plugs-found")!;
  btn.disabled = true;
  btn.textContent = "Scanning…";
  try {
    const r = await api<{ setup_networks: SetupNetwork[]; unconfigured: Unconfigured[] }>("POST", "/api/plugs/scan", {});
    const auto = latestPlugs()?.automatic_setup ?? false;
    // A long button press wipes the plug's pin map, so restoring the
    // template is the default; it is harmless on a plug that still has it.
    const profileSelect = `
      <select class="search-input" title="Pin template to load onto the plug">
        ${(latestPlugs()?.profiles ?? []).map((p, i) =>
          `<option value="${esc(p.id)}" ${i === 0 ? "selected" : ""}>${esc(p.label)} template</option>`).join("")}
        <option value="">Keep the plug's current template</option>
      </select>`;
    // The Pi 5's Wi-Fi firmware cannot join these plugs' setup networks
    // (status 16), so a phone hands the plug the hotspot details and the Pi
    // finishes over the hotspot. The automatic route stays as a fallback.
    const hs = latestPlugs()?.hotspot;
    const setupRows = r.setup_networks.map((n) => `
      <div class="found-row" data-ssid="${esc(n.ssid)}">
        <div class="found-meta">
          <div class="zone-label">${esc(n.ssid)}</div>
          <div class="zone-fixture">Setup mode · signal ${n.signal}% · channel ${esc(n.channel)}</div>
          <ol class="phone-steps">
            <li>On a phone, join <code>${esc(n.ssid)}</code> and open <code>http://192.168.4.1</code>.</li>
            <li>Choose <strong>${esc(hs?.ssid ?? "the lab hotspot")}</strong>, enter the password
                <code>${esc(hs?.password ?? "")}</code> and press <strong>Save</strong>.</li>
            <li>Switch the phone back, wait about 30 s, then press <strong>Scan for plugs</strong>.
                The plug appears below as waiting on the hotspot; press <strong>Initialise</strong>.</li>
          </ol>
        </div>
        <input class="search-input" type="text" maxlength="32" placeholder="Name, e.g. Bench 01 PSU">
        ${profileSelect}
        <button class="btn" data-action="setup" ${auto ? "" : "disabled title=\"Needs ./run.sh\""}
                title="The Pi joins the plug itself. Its Wi-Fi drops for about a minute, and the Pi 5 firmware often cannot connect.">Try automatic</button>
      </div>`).join("");
    const waitingRows = r.unconfigured.map((u) => `
      <div class="found-row" data-ip="${esc(u.ip)}">
        <div class="found-meta">
          <div class="zone-label">${esc(u.name)} <span class="muted">${esc(u.ip)}</span></div>
          <div class="zone-fixture">On the hotspot · MQTT ${u.mqtt_host ? `set to ${esc(u.mqtt_host)}` : "not set"}</div>
        </div>
        <input class="search-input" type="text" maxlength="32" placeholder="Name" value="${esc(u.name)}">
        ${profileSelect}
        <button class="btn btn-primary" data-action="configure">Initialise</button>
      </div>`).join("");
    host.innerHTML = setupRows || waitingRows
      ? setupRows + waitingRows
      : `<p class="plug-hint">No new plugs found. Make sure the plug is powered and its LED is blinking (setup mode), then scan again.</p>`;
  } catch (err) {
    host.innerHTML = `<p class="plug-hint">Scan failed: ${esc((err as Error).message)}</p>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "Scan for plugs";
  }
}

async function onFoundClick(root: HTMLElement, e: Event): Promise<void> {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
  if (!btn) return;
  const row = btn.closest<HTMLElement>(".found-row")!;
  const name = row.querySelector<HTMLInputElement>("input")!.value.trim();
  const profile = row.querySelector<HTMLSelectElement>("select")?.value ?? "";
  if (btn.dataset.action === "setup" && !confirm(
    "The Pi can only use one Wi-Fi channel at a time, so it will leave its usual Wi-Fi " +
    "and pause the hotspot for about a minute while it configures the plug. " +
    "Disconnect any phone from the plug's tasmota-… network first. Continue?")) return;
  try {
    const { job } = btn.dataset.action === "setup"
      ? await api<{ job: string }>("POST", "/api/plugs/setup", { ssid: row.dataset.ssid, name, profile })
      : await api<{ job: string }>("POST", "/api/plugs/configure", { ip: row.dataset.ip, name, profile });
    row.remove();
    void followJob(root, job);
  } catch (err) {
    alert((err as Error).message);
  }
}

async function followJob(root: HTMLElement, id: string): Promise<void> {
  const pill = root.querySelector<HTMLElement>("#plugs-job-pill")!;
  const sub = root.querySelector<HTMLElement>("#plugs-job-sub")!;
  const list = root.querySelector<HTMLElement>("#plugs-job-steps")!;
  const scanBtn = root.querySelector<HTMLButtonElement>("#plugs-scan")!;
  scanBtn.disabled = true;
  pill.className = "pill pill-info";
  pill.textContent = "Running";
  sub.textContent = "The Pi's Wi-Fi and hotspot pause for about a minute. This page reconnects by itself.";

  for (;;) {
    let job: Job;
    try {
      job = await api<Job>("GET", `/api/plugs/jobs/${id}`);
    } catch (err) {
      if ((err as Error).message === "no such job") {
        pill.className = "pill pill-crit";
        pill.textContent = "Lost";
        sub.textContent = "The server restarted during setup. Scan again to check the plug.";
        scanBtn.disabled = false;
        return;
      }
      // Expected while the hotspot is paused; keep trying.
      await new Promise((r) => setTimeout(r, JOB_POLL_MS));
      continue;
    }
    list.innerHTML = job.steps.map((st, i) => {
      const last = i === job.steps.length - 1;
      const cls = st.done ? "done" : job.state === "error" && last ? "failed" : "active";
      return `<li class="job-step ${cls}">${esc(st.text)}</li>`;
    }).join("");
    if (job.state !== "running") {
      const ok = job.state === "done";
      pill.className = `pill ${ok ? "pill-ok" : "pill-crit"}`;
      pill.textContent = ok ? "Done" : "Failed";
      sub.textContent = ok
        ? `Plug ${job.topic ?? ""} is online. It is listed as a spare plug at the top of the table; pick what it powers there.`
        : `Setup failed: ${job.error ?? "unknown error"}`;
      scanBtn.disabled = false;
      void refreshPlugs();
      return;
    }
    await new Promise((r) => setTimeout(r, JOB_POLL_MS));
  }
}
