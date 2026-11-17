/**
 * Overview page -- analytics dashboard.
 *
 * Every figure here is live or explicitly absent. Temperature, pressure,
 * humidity and the camera come from the host's hardware (see
 * pysim/sensors.py); workstation power comes from the smart plugs
 * allocated to stations (see plugsClient.ts); the VLC room's figures
 * come from its ESPs and camera (see vlcClient.ts). Where no sensor is
 * attached or no reading has arrived, the card says so instead of
 * showing a value.
 */

import {
  BarController,
  BarElement,
  CategoryScale,
  Chart,
  Filler,
  Legend,
  LineController,
  LineElement,
  LinearScale,
  PointElement,
  Tooltip,
} from "chart.js";

import {
  STATION_COUNT,
  formatWatts,
  stationStates,
  type StationState,
} from "../data/workstations";
import { latestPlugs, onPlugs, type PlugStatus, type PowerChain } from "../plugsClient";
import { statusColour } from "../statusSettings";
import {
  type Telemetry,
  latestTelemetry,
  onTelemetry,
  recordTemperature,
  temperatureHistory,
} from "../telemetry";
import { latestVlc, onVlc, vlcSummary, vlcUnreachable, type VlcStatus } from "../vlcClient";

Chart.register(
  BarController, BarElement, CategoryScale,
  LineController, LineElement, LinearScale,
  PointElement, Filler, Legend, Tooltip,
);
Chart.defaults.font.family = getComputedStyle(document.documentElement).fontFamily;
Chart.defaults.font.size = 12;

// ---------------------------------------------------------------------
// KPI cards
// ---------------------------------------------------------------------

type KpiStatus = "normal" | "warning" | "critical";

interface Kpi {
  key: string;
  label: string;
  value: string;
  unit?: string;
  status: KpiStatus;
  sub: string;
  trend?: string;
}

const NO_VALUE = "—";

function temperatureStatus(c: number): KpiStatus {
  if (c < 16 || c > 30) return "critical";
  if (c < 18 || c > 27) return "warning";
  return "normal";
}

function clockOf(iso: string): string {
  const d = iso ? new Date(iso) : new Date();
  return Number.isNaN(d.getTime()) ? "--:--:--" : d.toLocaleTimeString([], { hour12: false });
}

// Rendered in both states so the grid does not reflow when hardware
// appears or drops out mid-session.
function sensorKpis(t: Telemetry): Kpi[] {
  const bme = t.sensors.bme280;
  const live = bme.available;
  const sub = live ? `${bme.chip} · ${bme.address} · live` : "No sensor connected";
  const trend = live ? `Updated ${clockOf(t.ts)}` : "";
  const card = (key: string, label: string, v: number | undefined, unit: string, dp: number,
                status: KpiStatus = "normal"): Kpi => {
    const has = live && v !== undefined;
    return {
      key, label, trend,
      unit: has ? unit : undefined,
      value: has ? v.toFixed(dp) : NO_VALUE,
      status: has ? status : "normal",
      sub: live && v === undefined ? "Not measured by this sensor" : sub,
    };
  };
  return [
    card("temp", "Ambient temperature", bme.temperature_c, "°C", 1,
         bme.temperature_c !== undefined ? temperatureStatus(bme.temperature_c) : "normal"),
    card("pressure", "Barometric pressure", bme.pressure_hpa, "hPa", 1),
    card("humidity", "Relative humidity", bme.humidity_percent, "%", 1),
  ];
}

function plugKpis(s: PlugStatus | null, states: StationState[]): Kpi[] {
  const allocated = states.filter((st) => st.plugCount > 0);
  const readings = allocated.filter((st) => st.powerW !== null);
  const totalW = readings.reduce((sum, st) => sum + (st.powerW ?? 0), 0);
  const count = (status: StationState["status"]) => allocated.filter((st) => st.status === status).length;
  const active = count("on");
  const offline = allocated.filter((st) => st.offlineCount > 0).length;
  const plugs = s?.plugs ?? [];
  const online = plugs.filter((p) => p.online).length;

  return [
    {
      key: "power", label: "Total power draw",
      value: readings.length ? (totalW / 1000).toFixed(2) : NO_VALUE,
      unit: readings.length ? "kW" : undefined,
      status: "normal",
      sub: !allocated.length
        ? "No plugs allocated to stations"
        : readings.length
          ? `${readings.length} metered station${readings.length === 1 ? "" : "s"}`
          : "No readings from allocated plugs",
    },
    {
      key: "lux", label: "Ambient luminescence", value: NO_VALUE,
      status: "normal", sub: "No light sensor connected",
    },
    {
      key: "stations", label: "Active workstations",
      value: allocated.length ? `${active}/${allocated.length}` : NO_VALUE,
      status: offline ? "warning" : "normal",
      sub: allocated.length
        ? `${count("idle")} idle · ${count("off")} off · ${offline} offline`
        : "No plugs allocated to stations",
    },
    {
      key: "plugs", label: "Smart plugs online",
      value: s?.available && plugs.length ? `${online}/${plugs.length}` : NO_VALUE,
      status: s?.available && online < plugs.length ? "warning" : "normal",
      sub: !s?.available ? "Plug broker not connected" : plugs.length ? "Reporting over MQTT" : "No plugs connected",
    },
    {
      key: "allocated", label: "Stations with a plug",
      value: `${allocated.length}/${STATION_COUNT}`,
      status: "normal",
      sub: allocated.length ? "Allocated on the Smart Plugs page" : "No data until plugs are allocated",
    },
  ];
}

// ---------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------

const CHART_INSTANCES = new Map<string, Chart>();
let mounted = false;

export function mountOverviewPage(root: HTMLElement): void {
  if (mounted) {
    for (const c of CHART_INSTANCES.values()) c.resize();
    return;
  }
  mounted = true;

  root.classList.add("page-overview");
  root.innerHTML = `
    <div class="page-inner">
      <div class="page-header">
        <div>
          <h2 class="page-title">
            <span class="page-title-light">Electronics Lab</span>
            <span class="page-title-bold">Overview</span>
          </h2>
        </div>
      </div>

      <div id="kpi-row" class="kpi-row"></div>

      <section class="card vlc-summary">
        <header class="card-header">
          <div>
            <h3>VLC Room</h3>
            <div class="card-sub">LightNet-Sense · ceiling LED transmitters, wall photodiodes and ceiling camera</div>
          </div>
          <div class="page-actions">
            <span class="pill pill-neutral" id="vlc-summary-pill">Connecting…</span>
            <a class="btn" href="#/sensing">Sensing &amp; LEDs</a>
            <a class="btn" href="#/room">Room in 3D</a>
          </div>
        </header>
        <div class="kpi-row" id="vlc-summary-kpis"></div>
      </section>

      <div class="grid-2">
        <section class="card chart-card">
          <header class="card-header">
            <div>
              <h3>Lab hall temperature</h3>
              <div class="card-sub" id="temp-chart-sub">BME280</div>
            </div>
            <span class="pill pill-neutral" id="temp-chart-pill">No sensor</span>
          </header>
          <div class="chart-body">
            <canvas id="chart-temp" hidden></canvas>
            <div class="empty-state" id="temp-empty">No temperature sensor connected</div>
          </div>
        </section>

        <section class="card chart-card">
          <header class="card-header">
            <div>
              <h3>Workstation power draw</h3>
              <div class="card-sub">Top 10 stations by current draw · Watts</div>
            </div>
            <span class="pill pill-neutral" id="pill-total-power">No data</span>
          </header>
          <div class="chart-body">
            <canvas id="chart-power" hidden></canvas>
            <div class="empty-state" id="power-empty">No plugs allocated to stations</div>
          </div>
        </section>
      </div>

      <div class="grid-2">
        <section class="card chart-card">
          <header class="card-header">
            <div>
              <h3>Luminescence levels</h3>
              <div class="card-sub">Light sensor</div>
            </div>
            <span class="pill pill-neutral">No sensor</span>
          </header>
          <div class="chart-body">
            <div class="empty-state">No light sensor connected</div>
          </div>
        </section>

        <section class="card">
          <header class="card-header">
            <div>
              <h3>Lighting control</h3>
              <div class="card-sub">Zone-level status and override</div>
            </div>
            <span class="pill pill-neutral">Not connected</span>
          </header>
          <div class="empty-state">No lighting controllers connected</div>
        </section>
      </div>

      <div class="grid-2">
        <section class="card">
          <header class="card-header">
            <div>
              <h3>Lab camera</h3>
              <div class="card-sub" id="camera-sub">Raspberry Pi camera · stills</div>
            </div>
            <span class="pill pill-neutral" id="camera-pill">Offline</span>
          </header>
          <div class="camera-frame">
            <img id="camera-img" alt="Live still from the lab camera" hidden>
            <div class="camera-empty" id="camera-empty">No camera connected</div>
          </div>
        </section>

        <section class="card">
          <header class="card-header">
            <div>
              <h3>Hardware status</h3>
              <div class="card-sub">Sensors and devices attached to the host</div>
            </div>
          </header>
          <dl class="hw-list" id="hw-list"></dl>
        </section>
      </div>
    </div>
  `;

  installTemperatureChart(root);
  installPowerChart(root);
  installCamera(root);

  // Canvas text is rasterised with whatever font is ready at draw time,
  // so charts drawn before Roboto Condensed arrives keep the fallback.
  void document.fonts.ready.then(() => {
    for (const chart of CHART_INSTANCES.values()) chart.update("none");
  });

  onTelemetry((t) => {
    const bme = t.sensors.bme280;
    if (bme.available && bme.temperature_c !== undefined) recordTemperature(bme.temperature_c);
    refreshKpis(root);
    refreshTemperatureChart(root, t);
    refreshCamera(root, t);
    refreshHardwareList(root);
  });
  onPlugs(() => {
    refreshKpis(root);
    refreshPowerChart(root);
    refreshHardwareList(root);
    refreshVlcSummary(root, latestVlc());
  });
  onVlc((s) => {
    refreshVlcSummary(root, s);
    refreshHardwareList(root);
  });
}

/** The VLC room's mains -> UPS -> PC/monitor chain (pysim/power_chain.py). */
function roomPowerKpi(plugs: PlugStatus | null): Kpi {
  const chain = plugs?.power_chain;
  const base = { key: "vlc-power", label: "Room power" };
  if (!chain || chain.mode === "unmonitored") {
    return { ...base, value: NO_VALUE, status: "normal", sub: "Mains, UPS, PC and monitor plugs not allocated" };
  }
  const by: Record<PowerChain["mode"], [string, KpiStatus, string]> = {
    mains: ["Mains", "normal", "UPS on mains, PC and monitor powered"],
    battery: ["Battery", "warning", "Mains lost: the UPS is powering the PC and monitor"],
    ups_lost: ["UPS out", "critical", "UPS output lost: PC and monitor have no power"],
    blackout: ["No power", "critical", "No mains and no UPS output"],
    unknown: ["Partial", "normal", "Some links have no plug"],
    unmonitored: [NO_VALUE, "normal", ""],
  };
  const [value, status, sub] = by[chain.mode];
  return { ...base, value, status, sub };
}

function refreshVlcSummary(root: HTMLElement, s: VlcStatus | null): void {
  const pill = root.querySelector<HTMLElement>("#vlc-summary-pill")!;
  const reachable = !!s && !vlcUnreachable();
  const v = reachable ? vlcSummary(s) : null;
  const boards = v ? v.receiversLive + Number(v.ceilingLive) : 0;
  pill.className = `pill ${!v ? "pill-warn" : boards === 5 ? "pill-ok" : boards ? "pill-warn" : "pill-neutral"}`;
  pill.textContent = !v ? "Pi not answering" : boards ? `${boards}/5 boards live` : "No boards reporting";

  const kpis: Kpi[] = [
    {
      key: "vlc-rx", label: "Wall receivers live",
      value: v ? `${v.receiversLive}/${v.receiversExpected}` : NO_VALUE,
      status: !v || v.receiversLive === v.receiversExpected ? "normal" : v.receiversLive ? "warning" : "critical",
      sub: "BPW34 photodiodes · 4,000 samples/s",
    },
    {
      key: "vlc-leds", label: "Sensing LEDs",
      value: v?.ledHz != null ? String(v.ledHz) : v?.ledsMixed ? "Mixed" : NO_VALUE,
      unit: v?.ledHz != null ? "Hz" : undefined,
      status: v && !v.ceilingLive ? "warning" : "normal",
      sub: v?.ceilingLive ? "Six ceiling transmitters" : "Ceiling ESP not reporting",
    },
    {
      key: "vlc-temp", label: "Room temperature",
      value: v?.temperatureC != null ? v.temperatureC.toFixed(1) : NO_VALUE,
      unit: v?.temperatureC != null ? "°C" : undefined,
      status: v?.temperatureC != null ? temperatureStatus(v.temperatureC) : "normal",
      sub: v?.temperatureC != null ? `AM2301 · ${v.humidityPercent?.toFixed(0) ?? NO_VALUE}% RH` : "AM2301 on the ceiling ESP",
    },
    {
      key: "vlc-position", label: "Light-sensing position",
      value: v?.position ?? NO_VALUE, status: "normal",
      sub: v?.position ? "Live prediction" : "Live prediction is off",
    },
    roomPowerKpi(latestPlugs()),
  ];
  root.querySelector<HTMLElement>("#vlc-summary-kpis")!.innerHTML = kpis.map((k) => `
    <article class="kpi-card kpi-${k.status}">
      <header class="kpi-header">
        <div class="kpi-label">${k.label}</div>
        <span class="status-dot status-${k.status}" title="${k.status}"></span>
      </header>
      <div class="kpi-value">
        <span class="kpi-num">${escapeText(k.value)}</span>
        ${k.unit ? `<span class="kpi-unit">${k.unit}</span>` : ""}
      </div>
      <div class="kpi-sub">${escapeText(k.sub)}</div>
    </article>
  `).join("");
}

function escapeText(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

function refreshKpis(root: HTMLElement): void {
  const plugs = latestPlugs();
  const kpis = [...sensorKpis(latestTelemetry()), ...plugKpis(plugs, stationStates(plugs))];
  root.querySelector<HTMLElement>("#kpi-row")!.innerHTML = kpis.map((k) => `
    <article class="kpi-card kpi-${k.status}">
      <header class="kpi-header">
        <div class="kpi-label">${k.label}</div>
        <span class="status-dot status-${k.status}" title="${k.status}"></span>
      </header>
      <div class="kpi-value">
        <span class="kpi-num">${k.value}</span>
        ${k.unit ? `<span class="kpi-unit">${k.unit}</span>` : ""}
      </div>
      <div class="kpi-sub">${k.sub}</div>
      <div class="kpi-trend">${k.trend ?? ""}</div>
    </article>
  `).join("");
}

// ---------------------------------------------------------------------
// Temperature chart
// ---------------------------------------------------------------------

function installTemperatureChart(root: HTMLElement): void {
  const canvas = root.querySelector<HTMLCanvasElement>("#chart-temp")!;
  const chart = new Chart(canvas, {
    type: "line",
    data: {
      labels: [],
      datasets: [{
        label: "BME280",
        data: [],
        borderColor: getCssVar("--accent"),
        backgroundColor: getCssVarAlpha("--accent", 0.10),
        fill: true,
        tension: 0.35,
        pointRadius: 0,
        borderWidth: 2,
      }],
    },
    options: sharedChartOptions({ yUnit: "°C" }),
  });
  CHART_INSTANCES.set("temp", chart);
}

function refreshTemperatureChart(root: HTMLElement, t: Telemetry): void {
  const chart = CHART_INSTANCES.get("temp");
  if (!chart) return;
  const bme = t.sensors.bme280;
  const { labels, values } = temperatureHistory();
  const hasData = values.length > 0;

  const canvas = root.querySelector<HTMLCanvasElement>("#chart-temp")!;
  const empty = root.querySelector<HTMLElement>("#temp-empty")!;
  const pill = root.querySelector<HTMLElement>("#temp-chart-pill")!;
  const sub = root.querySelector<HTMLElement>("#temp-chart-sub")!;

  canvas.hidden = !hasData;
  empty.hidden = hasData;
  empty.textContent = bme.available ? "Waiting for the first reading" : "No temperature sensor connected";
  pill.className = `pill ${bme.available ? "pill-ok" : "pill-neutral"}`;
  pill.textContent = bme.available ? "Live" : hasData ? "Sensor lost" : "No sensor";
  sub.textContent = hasData
    ? `BME280 · ${values.length} reading${values.length === 1 ? "" : "s"} since page load`
    : "BME280";

  if (!hasData) return;
  chart.data.labels = labels;
  chart.data.datasets[0].data = values;
  chart.update("none");
}

// ---------------------------------------------------------------------
// Power chart
// ---------------------------------------------------------------------

let topStations: StationState[] = [];

function barColours(stations: StationState[]): string[] {
  return stations.map((st) => statusColour(st.status));
}

function installPowerChart(root: HTMLElement): void {
  const canvas = root.querySelector<HTMLCanvasElement>("#chart-power")!;
  const chart = new Chart(canvas, {
    type: "bar",
    data: {
      labels: [],
      datasets: [{
        label: "Current draw (W)",
        data: [],
        backgroundColor: [],
        borderRadius: 3,
      }],
    },
    options: {
      indexAxis: "y",
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (ctx) => {
              const v = ctx.parsed.x;
              return v == null ? "" : `${v.toFixed(0)} W`;
            },
          },
        },
      },
      scales: {
        x: {
          beginAtZero: true,
          grid: { color: getCssVarAlpha("--border", 0.5) },
          ticks: { color: getCssVar("--muted"), callback: (v) => `${v} W` },
        },
        y: {
          grid: { display: false },
          ticks: { color: getCssVar("--text") },
        },
      },
    },
  });
  CHART_INSTANCES.set("power", chart);
}

function refreshPowerChart(root: HTMLElement): void {
  const chart = CHART_INSTANCES.get("power");
  if (!chart) return;
  const states = stationStates(latestPlugs());
  const allocated = states.filter((st) => st.plugCount > 0);
  const readings = allocated.filter((st) => st.powerW !== null);
  topStations = [...readings].sort((a, b) => (b.powerW ?? 0) - (a.powerW ?? 0)).slice(0, 10);

  const canvas = root.querySelector<HTMLCanvasElement>("#chart-power")!;
  const empty = root.querySelector<HTMLElement>("#power-empty")!;
  const pill = root.querySelector<HTMLElement>("#pill-total-power")!;
  const hasData = topStations.length > 0;

  canvas.hidden = !hasData;
  empty.hidden = hasData;
  empty.textContent = allocated.length
    ? "No power readings from the allocated plugs"
    : "No plugs allocated to stations";
  const total = readings.reduce((sum, st) => sum + (st.powerW ?? 0), 0);
  pill.className = `pill ${hasData ? "pill-warn" : "pill-neutral"}`;
  pill.textContent = hasData ? `Total: ${formatWatts(total)}` : "No data";

  if (!hasData) return;
  chart.data.labels = topStations.map((st) => st.split ? `${st.station.label} · ${st.plugCount} instruments` : `${st.station.label} · ${st.plug?.name ?? st.topic}`);
  chart.data.datasets[0].data = topStations.map((st) => st.powerW ?? 0);
  chart.data.datasets[0].backgroundColor = barColours(topStations);
  chart.update("none");
}

// ---------------------------------------------------------------------
// Camera + hardware status
// ---------------------------------------------------------------------

const CAMERA_REFRESH_MS = 1000;
let cameraLive = false;
let cameraTimer: number | undefined;
let requestFrame: () => void = () => {};

function installCamera(root: HTMLElement): void {
  const img = root.querySelector<HTMLImageElement>("#camera-img")!;
  const empty = root.querySelector<HTMLElement>("#camera-empty")!;

  const schedule = (ms: number) => {
    window.clearTimeout(cameraTimer);
    cameraTimer = window.setTimeout(requestFrame, ms);
  };

  // Each frame is requested only after the previous one settles, so a
  // slow link never builds a queue of in-flight snapshots.
  requestFrame = () => {
    if (!cameraLive) return;
    if (document.hidden || root.offsetParent === null) {
      schedule(CAMERA_REFRESH_MS);
      return;
    }
    img.src = `/api/camera/snapshot.jpg?t=${Date.now()}`;
  };

  img.addEventListener("load", () => {
    img.hidden = false;
    empty.hidden = true;
    schedule(CAMERA_REFRESH_MS);
  });
  img.addEventListener("error", () => schedule(CAMERA_REFRESH_MS * 3));
}

function refreshCamera(root: HTMLElement, t: Telemetry): void {
  const cam = t.sensors.camera;
  const pill = root.querySelector<HTMLElement>("#camera-pill")!;
  const sub = root.querySelector<HTMLElement>("#camera-sub")!;
  pill.className = `pill ${cam.available ? "pill-ok" : "pill-neutral"}`;
  pill.textContent = cam.available ? "Live" : "Offline";
  sub.textContent = cam.available
    ? `Raspberry Pi camera · ${cam.model ?? "unknown"} · ~1 frame/s`
    : "Raspberry Pi camera · stills";

  if (cam.available && !cameraLive) {
    cameraLive = true;
    requestFrame();
  } else if (!cam.available && cameraLive) {
    cameraLive = false;
    window.clearTimeout(cameraTimer);
    root.querySelector<HTMLImageElement>("#camera-img")!.hidden = true;
    root.querySelector<HTMLElement>("#camera-empty")!.hidden = false;
  }
}

function refreshHardwareList(root: HTMLElement): void {
  const t = latestTelemetry();
  const bme = t.sensors.bme280;
  const cam = t.sensors.camera;
  const s = latestPlugs();
  const plugs = s?.plugs ?? [];
  const online = plugs.filter((p) => p.online).length;
  const rows: [string, boolean, string][] = [
    ["BME280", bme.available,
      bme.available ? `${bme.chip} at ${bme.address} on I2C bus 1` : bme.error ?? "Not detected"],
    ["Camera", cam.available,
      cam.available ? `${cam.model} via picamera2` : cam.error ?? "Not detected"],
    ["Light sensor", false, "Not detected"],
    ["Smart plugs", !!s?.available && online > 0,
      !s?.available ? s?.error ?? "Not available"
        : plugs.length ? `${online} of ${plugs.length} online via MQTT` : "Broker connected · no plugs yet"],
  ];
  const vlc = latestVlc();
  if (vlc) {
    const live = vlc.receivers.filter((r) => r.status === "live").length;
    const ceiling = vlc.ceilings[0];
    rows.push(
      ["VLC wall receivers", live > 0, `${live} of 4 live via MQTT`],
      ["VLC ceiling ESP", ceiling?.status === "live",
        ceiling?.status === "live" ? `Live · ${ceiling.address ?? "Wi-Fi"}` : ceiling ? "Not reporting" : "Not seen"],
      ["VLC room camera", vlc.camera.online, vlc.camera.online ? "Online via MQTT" : "Offline"],
    );
  }
  // Error strings come from the server, so build nodes rather than HTML.
  const list = root.querySelector<HTMLElement>("#hw-list")!;
  list.replaceChildren(...rows.flatMap(([name, ok, detail]) => {
    const dt = document.createElement("dt");
    const dot = document.createElement("span");
    dot.className = `status-dot status-${ok ? "normal" : "idle"}`;
    dt.append(dot, name);
    const dd = document.createElement("dd");
    dd.textContent = detail;
    return [dt, dd];
  }));
}

// ---------------------------------------------------------------------
// Chart helpers
// ---------------------------------------------------------------------

interface SharedOpts { yUnit?: string; legend?: boolean; }

function sharedChartOptions(opts: SharedOpts) {
  const { yUnit, legend } = opts;
  const gridCol = getCssVarAlpha("--border", 0.5);
  const muted = getCssVar("--muted");
  const text = getCssVar("--text");
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false as const,
    plugins: {
      legend: legend
        ? { display: true, position: "bottom" as const, labels: { color: text, boxWidth: 10 } }
        : { display: false },
      tooltip: { enabled: true },
    },
    scales: {
      x: {
        grid: { color: gridCol },
        ticks: { color: muted, maxTicksLimit: 8 },
      },
      y: {
        grid: { color: gridCol },
        ticks: { color: muted, callback: (v: string | number) => `${v}${yUnit ?? ""}` },
      },
    },
  } as any;
}

export function repaintOverviewCharts(): void {
  const powerChart = CHART_INSTANCES.get("power");
  if (powerChart) {
    powerChart.data.datasets[0].backgroundColor = barColours(topStations);
  }
  for (const chart of CHART_INSTANCES.values()) chart.update("none");
}

function getCssVar(name: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || "#888";
}

function getCssVarAlpha(name: string, alpha: number): string {
  const hex = getCssVar(name);
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex);
  if (!m) return `rgba(136,136,136,${alpha})`;
  let r: number, g: number, b: number;
  if (m[1].length === 3) {
    r = parseInt(m[1][0] + m[1][0], 16);
    g = parseInt(m[1][1] + m[1][1], 16);
    b = parseInt(m[1][2] + m[1][2], 16);
  } else {
    r = parseInt(m[1].slice(0, 2), 16);
    g = parseInt(m[1].slice(2, 4), 16);
    b = parseInt(m[1].slice(4, 6), 16);
  }
  return `rgba(${r},${g},${b},${alpha})`;
}
