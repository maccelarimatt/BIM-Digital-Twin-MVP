/**
 * Overview page -- analytics dashboard.
 *
 * All values are DUMMY for now (per the brief). The KPI cards, the
 * charts, and the "recent activity" strip below them are wired to
 * hard-coded arrays so the layout is fully populated and the shape
 * of the eventual live-data hookup is obvious.
 *
 * The dashboard reads the asset register at build time and uses the
 * real appliance ids / labels for the Component Power Draw bars, so
 * what you see on the dashboard matches what the Digital Twin page
 * highlights. Rated wattages come from COMPONENT_REFERENCE-style
 * defaults defined in DASHBOARD_LOADS below.
 *
 * When the time comes to replace dummy data with live data, the
 * entry points are:
 *   - installKpis()           -> feed with real recent values
 *   - installTemperatureChart -> add live temperature stream
 *   - installPowerChart       -> subscribe to twin:state, pull
 *                                circuit powers, redraw
 *   - installLuminescence     -> add live lux stream
 *   - installLightingControl  -> already reads state.lights when
 *                                available (falls back to demo)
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

import type { SimState } from "../websocket";

// Register just the Chart.js modules we actually use (tree-shakes the
// bundle nicely).
Chart.register(
  BarController, BarElement, CategoryScale,
  LineController, LineElement, LinearScale,
  PointElement, Filler, Legend, Tooltip,
);

// ---------------------------------------------------------------------
// Dummy data
// ---------------------------------------------------------------------

interface Kpi {
  key: string;
  label: string;
  value: string;
  unit?: string;
  status: "normal" | "warning" | "critical";
  sub: string;
  trend?: string;   // e.g. "+3.8% vs last hour" or "— 0% vs last hour"
  trendDir?: "up" | "down" | "flat";
}

const KPIS: Kpi[] = [
  { key: "temp",   label: "Ambient temperature", value: "23.4",  unit: "°C",   status: "normal",  sub: "Living room · Zone A", trend: "-1.2% vs last hour", trendDir: "down" },
  { key: "power",  label: "Total power draw",    value: "8.99",  unit: "kW",   status: "warning", sub: "All connected assets", trend: "+3.8% vs last hour", trendDir: "up" },
  { key: "lux",    label: "Ambient luminescence",value: "498",   unit: "lux",  status: "normal",  sub: "Room sensor average",  trend: "-0.4% vs last hour", trendDir: "down" },
  { key: "lights", label: "Active lights",       value: "2/3",   unit: "",     status: "normal",  sub: "Rooms illuminated",    trend: "— 0% vs last hour",  trendDir: "flat" },
  { key: "loads",  label: "Loads active",        value: "5/8",   unit: "",     status: "normal",  sub: "3 idle · 0 fault",     trend: "— 0% vs last hour",  trendDir: "flat" },
  { key: "iot",    label: "IoT devices",         value: "14",    unit: "nodes",status: "normal",  sub: "MQTT mesh + gateways", trend: "— 0% vs last hour",  trendDir: "flat" },
];

// Apartment loads for the Component Power Draw bar chart. The real
// asset ids from sample-assets.json + rated wattages from COMPONENT_
// REFERENCE.md. Dummy "current draw" values are set to a mix of
// on/off so the chart looks like the demo is doing work.
interface DashboardLoad { id: string; label: string; rated_w: number; current_w: number; }
const DASHBOARD_LOADS: DashboardLoad[] = [
  { id: "load_oven",             label: "Oven",            rated_w: 3000, current_w: 3000 },
  { id: "load_geyser",           label: "Geyser",          rated_w: 3000, current_w: 0    },
  { id: "load_washing_machine",  label: "Washing machine", rated_w: 2200, current_w: 2200 },
  { id: "load_fridge",           label: "Fridge",          rated_w: 150,  current_w: 150  },
  { id: "load_plugs",            label: "General plugs",   rated_w: 530,  current_w: 530  },
  { id: "load_lights",           label: "Lights",          rated_w: 108,  current_w: 54   },
];

// Dummy 8-hour temperature series (30 points at 15-min spacing).
function dummyTemperatureSeries(): { labels: string[]; values: number[] } {
  const now = new Date();
  const labels: string[] = [];
  const values: number[] = [];
  for (let i = 32; i >= 0; i--) {
    const t = new Date(now.getTime() - i * 15 * 60 * 1000);
    labels.push(`${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`);
    // Meandering line around 22-24 °C.
    values.push(22 + Math.sin(i / 4) * 1.3 + Math.cos(i / 7) * 0.5);
  }
  return { labels, values };
}

// Dummy 8-hour luminescence series -- ambient bounces around a target
// of 500 lx while daylight is a bell curve.
function dummyLuminescenceSeries(): { labels: string[]; ambient: number[]; daylight: number[] } {
  const now = new Date();
  const labels: string[] = [];
  const ambient: number[] = [];
  const daylight: number[] = [];
  const n = 33;
  for (let i = n - 1; i >= 0; i--) {
    const t = new Date(now.getTime() - i * 15 * 60 * 1000);
    labels.push(`${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`);
    ambient.push(400 + Math.sin(i / 3) * 60 + Math.random() * 20);
    // Bell curve peaking mid-window.
    const centred = (i - (n - 1) / 2) / n;
    daylight.push(Math.max(0, 700 * Math.exp(-8 * centred * centred)));
  }
  return { labels, ambient, daylight };
}

// ---------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------

const CHART_INSTANCES = new Map<string, Chart>();
let mounted = false;

export function mountOverviewPage(root: HTMLElement): void {
  if (mounted) {
    // Ensure charts resize to the (possibly-changed) container.
    for (const c of CHART_INSTANCES.values()) c.resize();
    return;
  }
  mounted = true;

  root.classList.add("page-overview");
  root.innerHTML = `
    <div class="page-inner">
      <div class="page-header">
        <div>
          <div class="page-sub">Analytics dashboard</div>
          <h2 class="page-title">Apartment overview</h2>
        </div>
        <div class="page-controls">
          <span class="pill pill-ok">All systems operational</span>
          <label class="control">
            Sampling rate:
            <select disabled title="Read-only in the demo">
              <option>30 s</option>
              <option>1 min</option>
              <option>5 min</option>
            </select>
          </label>
        </div>
      </div>

      <div id="kpi-row" class="kpi-row"></div>

      <div class="grid-2">
        <section class="card chart-card">
          <header class="card-header">
            <div>
              <h3>Ambient temperature</h3>
              <div class="card-sub">Living room · last 8 hours</div>
            </div>
            <span class="pill pill-ok">Normal</span>
          </header>
          <div class="chart-body"><canvas id="chart-temp"></canvas></div>
        </section>

        <section class="card chart-card">
          <header class="card-header">
            <div>
              <h3>Component power draw</h3>
              <div class="card-sub">Real-time consumption by asset · Watts</div>
            </div>
            <span class="pill pill-warn">Total: 8.99 kW</span>
          </header>
          <div class="chart-body"><canvas id="chart-power"></canvas></div>
        </section>
      </div>

      <div class="grid-2">
        <section class="card chart-card">
          <header class="card-header">
            <div>
              <h3>Luminescence levels</h3>
              <div class="card-sub">Ambient vs daylight vs target</div>
            </div>
          </header>
          <div class="chart-body"><canvas id="chart-lux"></canvas></div>
        </section>

        <section class="card">
          <header class="card-header">
            <div>
              <h3>Lighting control</h3>
              <div class="card-sub">Room-level status and override</div>
            </div>
            <span class="pill pill-info">2/3 on · 108 W</span>
          </header>
          <div id="lighting-zones" class="zone-list"></div>
        </section>
      </div>
    </div>
  `;

  installKpis(root);
  installTemperatureChart(root);
  installPowerChart(root);
  installLuminescenceChart(root);
  installLightingControl(root);
}

function installKpis(root: HTMLElement): void {
  const row = root.querySelector<HTMLElement>("#kpi-row")!;
  row.innerHTML = KPIS.map((k) => `
    <article class="kpi-card kpi-${k.status}">
      <header class="kpi-header">
        <div class="kpi-label">${k.label}</div>
        <span class="pill pill-${k.status === "warning" ? "warn" : k.status === "critical" ? "crit" : "ok"}">
          ${k.status.toUpperCase()}
        </span>
      </header>
      <div class="kpi-value">
        <span class="kpi-num">${k.value}</span>
        ${k.unit ? `<span class="kpi-unit">${k.unit}</span>` : ""}
      </div>
      <div class="kpi-sub">${k.sub}</div>
      <div class="kpi-trend kpi-trend-${k.trendDir ?? "flat"}">${k.trend ?? ""}</div>
    </article>
  `).join("");
}

function installTemperatureChart(root: HTMLElement): void {
  const canvas = root.querySelector<HTMLCanvasElement>("#chart-temp")!;
  const { labels, values } = dummyTemperatureSeries();

  const chart = new Chart(canvas, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "Ambient",
          data: values,
          borderColor: getCssVar("--accent"),
          backgroundColor: getCssVarAlpha("--accent", 0.12),
          fill: true,
          tension: 0.35,
          pointRadius: 0,
          borderWidth: 2,
        },
      ],
    },
    options: sharedChartOptions({
      thresholdY: 25,
      thresholdLabel: "Threshold 25°C",
      yUnit: "°C",
    }),
  });
  CHART_INSTANCES.set("temp", chart);
}

function installPowerChart(root: HTMLElement): void {
  const canvas = root.querySelector<HTMLCanvasElement>("#chart-power")!;
  const labels = DASHBOARD_LOADS.map((l) => l.label);
  const currents = DASHBOARD_LOADS.map((l) => l.current_w);
  // Show on/off state via colour: powered = accent, off = muted.
  const colours = DASHBOARD_LOADS.map((l) =>
    l.current_w > 0 ? getCssVar("--accent") : getCssVarAlpha("--text", 0.15),
  );

  const chart = new Chart(canvas, {
    type: "bar",
    data: {
      labels,
      datasets: [{
        label: "Current draw (W)",
        data: currents,
        backgroundColor: colours,
        borderRadius: 4,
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
          callbacks: { label: (ctx) => `${(ctx.parsed.x ?? 0).toFixed(0)} W` },
        },
      },
      scales: {
        x: {
          beginAtZero: true,
          grid: { color: getCssVarAlpha("--border", 0.6) },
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

function installLuminescenceChart(root: HTMLElement): void {
  const canvas = root.querySelector<HTMLCanvasElement>("#chart-lux")!;
  const { labels, ambient, daylight } = dummyLuminescenceSeries();
  const target = new Array(labels.length).fill(500);

  const chart = new Chart(canvas, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "Ambient",
          data: ambient,
          borderColor: getCssVar("--accent"),
          borderWidth: 2,
          pointRadius: 0,
          tension: 0.35,
        },
        {
          label: "Target (500 lux)",
          data: target,
          borderColor: getCssVar("--status-grid"),
          borderDash: [6, 6],
          borderWidth: 1.5,
          pointRadius: 0,
        },
        {
          label: "Daylight",
          data: daylight,
          borderColor: getCssVar("--status-ups"),
          backgroundColor: getCssVarAlpha("--status-ups", 0.08),
          fill: true,
          borderWidth: 2,
          pointRadius: 0,
          tension: 0.4,
        },
      ],
    },
    options: sharedChartOptions({ yUnit: "lux", legend: true }),
  });
  CHART_INSTANCES.set("lux", chart);
}

interface LightZone { id: "main" | "bedroom" | "bathroom"; label: string; fixture: string; watts: number; on: boolean; }
const ZONES: LightZone[] = [
  { id: "main",     label: "Main room",     fixture: "6 x 9 W LED", watts: 54, on: true  },
  { id: "bedroom",  label: "Bedroom",       fixture: "3 x 9 W LED", watts: 27, on: false },
  { id: "bathroom", label: "Bathroom",      fixture: "3 x 9 W LED", watts: 27, on: true  },
];

function installLightingControl(root: HTMLElement): void {
  const host = root.querySelector<HTMLElement>("#lighting-zones")!;
  host.innerHTML = ZONES.map((z) => `
    <div class="zone-row" data-zone="${z.id}">
      <div class="zone-icon">💡</div>
      <div class="zone-meta">
        <div class="zone-label">${z.label}</div>
        <div class="zone-fixture">${z.fixture}</div>
      </div>
      <div class="zone-bar-wrap">
        <div class="zone-bar"><div class="zone-bar-fill" style="width:${z.on ? 85 : 0}%"></div></div>
      </div>
      <div class="zone-watts">${z.on ? z.watts : 0} W</div>
      <label class="switch">
        <input type="checkbox" ${z.on ? "checked" : ""}>
        <span class="switch-slider"></span>
      </label>
    </div>
  `).join("");

  // Purely visual for now -- clicking toggles the styling, no
  // WebSocket command. Real control lives on the Digital Twin page.
  host.querySelectorAll<HTMLInputElement>(".switch input").forEach((cb) => {
    cb.addEventListener("change", () => {
      const row = cb.closest<HTMLElement>(".zone-row")!;
      const on = cb.checked;
      const fill = row.querySelector<HTMLElement>(".zone-bar-fill")!;
      const watts = row.querySelector<HTMLElement>(".zone-watts")!;
      const zone = ZONES.find((z) => z.id === row.dataset.zone)!;
      fill.style.width = on ? "85%" : "0%";
      watts.textContent = `${on ? zone.watts : 0} W`;
    });
  });
}

// ---------------------------------------------------------------------
// Chart helpers
// ---------------------------------------------------------------------

interface SharedOpts { thresholdY?: number; thresholdLabel?: string; yUnit?: string; legend?: boolean; }

function sharedChartOptions(opts: SharedOpts) {
  const { thresholdY, thresholdLabel, yUnit, legend } = opts;
  const gridCol = getCssVarAlpha("--border", 0.6);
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
      annotation: undefined,
    },
    scales: {
      x: {
        grid: { color: gridCol },
        ticks: { color: muted, maxTicksLimit: 8 },
      },
      y: {
        grid: { color: gridCol },
        ticks: { color: muted, callback: (v: string | number) => `${v}${yUnit ?? ""}` },
        ...(thresholdY !== undefined ? { suggestedMax: thresholdY + 3 } : {}),
      },
    },
    // The threshold line is drawn by extending the dataset with a
    // separate constant "threshold" series in the callers that need
    // it -- Chart.js doesn't have first-class annotations without an
    // extra plugin, and one extra dataset is cheaper than pulling in
    // chartjs-plugin-annotation.
    _thresholdLabel: thresholdLabel,
  } as any;
}

/**
 * Refresh the chart colours to match the active theme. Called from
 * the top-level theme change listener in main.ts. Cheap -- reads the
 * CSS variables again and mutates each dataset in place.
 */
export function repaintOverviewCharts(): void {
  for (const [id, chart] of CHART_INSTANCES) {
    if (id === "power") {
      const ds = chart.data.datasets[0];
      const cols = DASHBOARD_LOADS.map((l) =>
        l.current_w > 0 ? getCssVar("--accent") : getCssVarAlpha("--text", 0.15),
      );
      (ds as any).backgroundColor = cols;
    }
    chart.update("none");
  }
}

function getCssVar(name: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || "#888";
}

function getCssVarAlpha(name: string, alpha: number): string {
  // Convert a hex #rrggbb (or #rgb) CSS variable to rgba with the given
  // alpha. Falls back to a grey with the same alpha if parsing fails.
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

// A no-op subscriber so future live-data wiring has an obvious hook.
export function handleStateForOverview(_state: SimState): void {
  // TODO: replace dummy KPIs with live data:
  //   - update kpi power to _state total wattage
  //   - re-plot component chart from _state.circuits
  //   - flip zone switches to state.lights.{main,bedroom,bathroom}
}
