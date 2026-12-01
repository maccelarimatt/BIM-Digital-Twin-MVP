/**
 * Power alerts across the top of every page.
 *
 * The Pi works out the VLC room's power chain (mains socket -> UPS -> PC
 * and monitor, pysim/power_chain.py) from the smart plugs and sends its
 * alerts with every /api/plugs poll. While any critical or warning alert
 * is active, a banner under the navigation says what happened and since
 * when (e.g. "Mains power lost in the VLC room. The UPS is on battery,
 * still powering the PC and monitor."), with a link to the room in 3D.
 * Dismissing it hides those alerts on this screen until a new one comes;
 * it returns by itself if the set of alerts changes. Information-only
 * alerts (a plug that stopped reporting while its device still has power)
 * are shown in the station panel, not here.
 */

import { onPlugs, type PowerAlert } from "./plugsClient";

export function mountPowerAlerts(host: HTMLElement): void {
  host.id = "power-alert";
  host.setAttribute("role", "alert");
  host.hidden = true;
  let dismissed = "";
  let shown: PowerAlert[] = [];

  const render = () => {
    const key = shown.map((a) => a.key).join(",");
    host.hidden = !shown.length || key === dismissed;
    document.body.classList.toggle("has-power-alert", !host.hidden);
    if (host.hidden) return;
    const critical = shown.some((a) => a.level === "critical");
    host.className = critical ? "power-alert-critical" : "power-alert-warning";
    host.innerHTML = `
      <svg class="power-alert-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M13 2 4 14h7l-1 8 9-12h-7z" />
      </svg>
      <div class="power-alert-text">
        ${shown.map((a) => `<div><strong>${esc(a.text)}</strong>
          <span class="power-alert-since">since ${esc(clock(a.since))}</span></div>`).join("")}
      </div>
      <a class="btn" href="#/room">View room</a>
      <button class="link-btn" type="button" data-action="dismiss">Dismiss</button>`;
  };

  host.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("[data-action='dismiss']")) {
      dismissed = shown.map((a) => a.key).join(",");
      render();
    }
  });

  onPlugs((s) => {
    const next = (s?.power_chain?.alerts ?? []).filter((a) => a.level !== "info");
    const before = shown.map((a) => a.key).join(",");
    shown = next;
    // A dismissed set that clears re-arms the banner for the next alert.
    if (!next.length) dismissed = "";
    if (before !== next.map((a) => a.key).join(",") || !host.hidden) render();
  });
}

function clock(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso;
  const sameDay = t.toDateString() === new Date().toDateString();
  return t.toLocaleString([], sameDay
    ? { hour: "2-digit", minute: "2-digit" }
    : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]!);
}
