/**
 * Smart plugs page -- live Tasmota plugs, and onboarding new ones.
 *
 * Everything here is LIVE: the server (pysim/plugs.py) mirrors each
 * plug's MQTT state and this page polls it. Onboarding runs as a server
 * job because joining a plug's setup network pauses the hotspot for
 * about a minute -- a phone browsing over the hotspot loses this page
 * meanwhile, so job polling simply retries until the server is back.
 *
 * Each initialised plug can be allocated to one lab workstation here, or
 * to one instrument of a station that is split into its four instruments
 * (see the twin's station panel or the assets page); the twin, assets and
 * overview pages read station power from it.
 *
 * Plug names, topics and errors come from devices or the server, so
 * they are always escaped before reaching innerHTML.
 */

import { AREAS, COMPONENTS, WORKSTATIONS, targetId, targetLabel } from "../data/workstations";
import {
  allocatePlug,
  api,
  latestPlugs,
  onPlugs,
  plugsStale,
  refreshPlugs,
  setPlugPower,
  type PlugStatus,
} from "../plugsClient";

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

let mounted = false;

export function mountPlugsPage(root: HTMLElement): void {
  if (mounted) return;
  mounted = true;
  root.classList.add("page-plugs");
  root.innerHTML = `
    <div class="page-inner">
      <div class="page-header">
        <div>
          <h2 class="page-title">
            <span class="page-title-light">Devices</span>
            <span class="page-title-bold">Smart plugs</span>
          </h2>
        </div>
        <div class="page-controls">
          <span class="pill pill-neutral" id="plugs-count">—</span>
          <span class="pill pill-neutral" id="plugs-broker">Connecting…</span>
        </div>
      </div>

      <div class="notice notice-info" id="plugs-notice" role="note" hidden></div>

      <section class="card">
        <header class="card-header">
          <div>
            <h3>Connected plugs</h3>
            <div class="card-sub">Tasmota plugs reporting to the lab MQTT broker · live</div>
          </div>
          <span class="pill pill-info" id="plugs-load">— W</span>
        </header>
        <div class="table-wrap">
          <table class="asset-table plug-table">
            <thead>
              <tr>
                <th>Status</th><th>Name</th><th>Station</th><th>Topic · IP</th><th>Power</th>
                <th class="num">Load</th><th class="num">Voltage</th><th class="num">Current</th>
                <th class="num">Today</th><th class="num">Signal</th><th></th>
              </tr>
            </thead>
            <tbody id="plugs-body"></tbody>
          </table>
        </div>
      </section>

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
      </div>
    </div>
  `;

  root.querySelector("#plugs-scan")!.addEventListener("click", () => void scan(root));
  root.querySelector("#plugs-body")!.addEventListener("click", (e) => void onTableClick(e));
  root.querySelector("#plugs-body")!.addEventListener("change", (e) => void onTableChange(e));
  root.querySelector("#plugs-found")!.addEventListener("click", (e) => void onFoundClick(root, e));

  onPlugs(() => render(root));
}

// ---------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]!);
}

function fmt(v: number | undefined, dp: number, unit: string): string {
  return v === undefined || v === null ? "—" : `${v.toFixed(dp)}<span class="unit">${unit}</span>`;
}

function stationSelect(s: PlugStatus, topic: string): string {
  const plugNames = new Map(s.plugs.map((p) => [p.topic, p.name]));
  const current = Object.keys(s.stations ?? {}).find((id) => s.stations[id] === topic) ?? "";
  const split = new Set(s.split ?? []);
  const option = (target: string, label: string) => {
    const holder = s.stations?.[target];
    const note = holder && holder !== topic ? ` (replaces ${plugNames.get(holder) ?? holder})` : "";
    return `<option value="${target}" ${target === current ? "selected" : ""}>${esc(label + note)}</option>`;
  };
  // A split station offers its instruments; any other offers the whole
  // station. Each shows only the targets that count in its current mode.
  const options = WORKSTATIONS.map((ws) => split.has(ws.id)
    ? `<optgroup label="${ws.label} (split)">${COMPONENTS.map((c) =>
        option(targetId(ws.id, c.id), `${ws.label} · ${c.label}`)).join("")}</optgroup>`
    : option(ws.id, ws.label)).join("")
    + AREAS.map((area) => `<optgroup label="${area.label}">${area.devices.map((d) =>
        option(d.id, `${area.label} · ${d.label}`)).join("")}</optgroup>`).join("");
  // An allocation kept for a station's other mode is still selectable.
  const stationId = current.split(":")[0];
  const inactive = current && split.has(stationId) !== current.includes(":")
    ? `<option value="${current}" selected>${esc(targetLabel(current))} (inactive: station ${split.has(stationId) ? "is split" : "not split"})</option>`
    : "";
  return `<select class="search-input station-select" data-action="station"
            title="Workstation or instrument this plug powers">
            <option value="" ${current ? "" : "selected"}>Not allocated</option>${inactive}${options}</select>`;
}

function render(root: HTMLElement): void {
  const s = latestPlugs();
  const stale = plugsStale();
  const broker = root.querySelector<HTMLElement>("#plugs-broker")!;
  const notice = root.querySelector<HTMLElement>("#plugs-notice")!;
  const count = root.querySelector<HTMLElement>("#plugs-count")!;
  const load = root.querySelector<HTMLElement>("#plugs-load")!;
  const body = root.querySelector<HTMLElement>("#plugs-body")!;

  broker.className = `pill ${s?.available && !stale ? "pill-ok" : "pill-warn"}`;
  broker.textContent = stale ? "Reconnecting to the Pi…" : s?.available ? "Broker connected" : "Broker offline";

  notice.hidden = !!s?.available;
  if (!s) {
    notice.innerHTML = "<strong>Smart plugs are unavailable.</strong> This server has no plug support. Start it with <code>./run.sh</code>.";
  } else if (!s.available) {
    notice.innerHTML = `<strong>Smart plugs are unavailable.</strong> ${esc(s.error)}. Start the site with <code>./run.sh</code> after running <code>./setup.sh</code>.`;
  }

  const plugs = s?.plugs ?? [];
  const online = plugs.filter((p) => p.online);
  count.textContent = `${online.length}/${plugs.length} online`;
  count.className = `pill ${online.length ? "pill-ok" : "pill-neutral"}`;
  const watts = online.reduce((sum, p) => sum + (p.energy?.Power ?? 0), 0);
  load.textContent = `${watts.toFixed(0)} W total`;

  const hs = root.querySelector<HTMLElement>("#plugs-hotspot")!;
  hs.innerHTML = s?.hotspot.ssid
    ? `<dt>Wi-Fi</dt><dd>${esc(s.hotspot.ssid)}</dd><dt>Password</dt><dd>${esc(s.hotspot.password)}</dd>`
    : "<dt>Hotspot</dt><dd>Not running</dd>";

  // Leave the table alone while a switch or station picker is in use.
  const active = document.activeElement;
  if (active && body.contains(active) && (active.tagName === "INPUT" || active.tagName === "SELECT")) return;

  if (!s || !plugs.length) {
    body.innerHTML = `<tr><td colspan="11" class="empty-cell">No plugs have connected yet. Use <strong>Add a plug</strong> below.</td></tr>`;
    return;
  }
  body.innerHTML = plugs.map((p) => {
    const on = p.power === "ON";
    const e = p.energy ?? {};
    return `
      <tr data-topic="${esc(p.topic)}">
        <td data-cell="status"><span class="status-dot status-${p.online ? (on ? "normal" : "idle") : "critical"}"></span>
            <span class="status-text">${p.online ? (on ? "On" : "Off") : "Offline"}</span></td>
        <td data-cell="name"><strong>${esc(p.name)}</strong>
            <button class="link-btn" data-action="rename" title="Rename this plug">Rename</button></td>
        <td data-cell="station" data-label="Station">${stationSelect(s, p.topic)}</td>
        <td data-cell="topic"><code>${esc(p.topic)}</code><div class="muted">${esc(p.ip ?? "—")}</div></td>
        <td data-cell="power"><label class="switch" title="${on ? "Switch off" : "Switch on"}">
              <input type="checkbox" data-action="power" ${on ? "checked" : ""} ${p.online ? "" : "disabled"}>
              <span class="switch-slider"></span></label></td>
        <td class="power-cell" data-cell="reading" data-label="Load">${fmt(e.Power, 0, "W")}</td>
        <td class="power-cell" data-cell="reading" data-label="Voltage">${fmt(e.Voltage, 0, "V")}</td>
        <td class="power-cell" data-cell="reading" data-label="Current">${fmt(e.Current, 3, "A")}</td>
        <td class="power-cell" data-cell="reading" data-label="Today">${fmt(e.Today, 3, "kWh")}</td>
        <td class="power-cell" data-cell="reading" data-label="Signal">${p.signal == null ? "—" : `${p.signal}<span class="unit">%</span>`}</td>
        <td data-cell="actions">${p.online ? "" : `<button class="link-btn" data-action="forget">Remove</button>`}</td>
      </tr>`;
  }).join("");
}

// ---------------------------------------------------------------------
// Plug actions
// ---------------------------------------------------------------------

async function onTableChange(e: Event): Promise<void> {
  const target = e.target as HTMLElement;
  const topic = target.closest<HTMLElement>("tr")!.dataset.topic!;
  if (target instanceof HTMLSelectElement && target.dataset.action === "station") {
    target.disabled = true;
    try {
      await allocatePlug(topic, target.value);
    } catch (err) {
      alert(`Could not allocate the plug: ${(err as Error).message}`);
    }
    target.blur();
    await refreshPlugs();
    return;
  }
  const input = target as HTMLInputElement;
  if (input.dataset.action !== "power") return;
  try {
    await setPlugPower(topic, input.checked);
  } catch (err) {
    input.checked = !input.checked;
    alert(`Could not switch the plug: ${(err as Error).message}`);
  }
  input.blur();
}

async function onTableClick(e: Event): Promise<void> {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
  if (!btn) return;
  const topic = btn.closest<HTMLElement>("tr")!.dataset.topic!;
  const plug = latestPlugs()?.plugs.find((p) => p.topic === topic);
  try {
    if (btn.dataset.action === "rename") {
      const name = prompt("New name for this plug", plug?.name ?? "");
      if (!name?.trim()) return;
      await api("POST", `/api/plugs/${encodeURIComponent(topic)}/name`, { name });
    } else if (btn.dataset.action === "forget") {
      await api("DELETE", `/api/plugs/${encodeURIComponent(topic)}`);
    }
  } catch (err) {
    alert((err as Error).message);
  }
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
        ? `Plug ${job.topic ?? ""} is online. Allocate it to a station in the table above.`
        : `Setup failed: ${job.error ?? "unknown error"}`;
      scanBtn.disabled = false;
      void refreshPlugs();
      return;
    }
    await new Promise((r) => setTimeout(r, JOB_POLL_MS));
  }
}
