/**
 * Overview page -- analytics dashboard.
 *
 * All numbers here are DUMMY. The workstation list is generated once
 * at module load in data/workstations.ts (deterministic seed), so
 * page refreshes are stable and both this page and Assets stay in
 * sync.
 *
 * When the IoT MQTT pipeline lands (see iot/README.md), the entry
 * points for a live-data upgrade are:
 *   - installKpis                subscribe to real snapshot deltas
 *   - installPowerChart          rebind to a live workstation stream
 *   - installTemperatureChart    add live temperature series
 *   - installLuminescenceChart   add live lux series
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
  ACTIVE_COUNT,
  IDLE_COUNT,
  STATION_COUNT,
  TOTAL_POWER_W,
  WORKSTATIONS,
} from "../data/workstations";

Chart.register(
  BarController, BarElement, CategoryScale,
  LineController, LineElement, LinearScale,
  PointElement, Filler, Legend, Tooltip,
);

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
  trendDir?: "up" | "down" | "flat";
}

function buildKpis(): Kpi[] {
  const kW = (TOTAL_POWER_W / 1000).toFixed(2);
  return [
    {
      key: "temp", label: "Ambient temperature", value: "22.8", unit: "°C",
      status: "normal", sub: "Lab hall · sensor mean",
      trend: "-0.4% vs last hour", trendDir: "down",
    },
    {
      key: "power", label: "Total power draw", value: kW, unit: "kW",
      status: TOTAL_POWER_W > 16000 ? "warning" : "normal",
      sub: `${STATION_COUNT} workstation aggregate`,
      trend: "+2.1% vs last hour", trendDir: "up",
    },
    {
      key: "lux", label: "Ambient luminescence", value: "512", unit: "lux",
      status: "normal", sub: "Overhead + daylight avg.",
      trend: "-0.4% vs last hour", trendDir: "down",
    },
    {
      key: "stations", label: "Active workstations",
      value: `${ACTIVE_COUNT}/${STATION_COUNT}`, unit: "",
      status: "normal", sub: `${IDLE_COUNT} idle · 0 fault`,
      trend: "0.0% vs last hour", trendDir: "flat",
    },
    {
      key: "units", label: "Units online", value: "248", unit: "",
      status: "normal", sub: "Bench equipment discovered",
      trend: "0.0% vs last hour", trendDir: "flat",
    },
    {
      key: "iot", label: "IoT devices", value: "14", unit: "nodes",
      status: "normal", sub: "MQTT mesh + gateways",
      trend: "0.0% vs last hour", trendDir: "flat",
    },
  ];
}

// ---------------------------------------------------------------------
// Time-series stubs (temperature + luminescence)
// ---------------------------------------------------------------------

function dummyTemperatureSeries(): { labels: string[]; values: number[] } {
  const now = new Date();
  const labels: string[] = [];
  const values: number[] = [];
  for (let i = 32; i >= 0; i--) {
    const t = new Date(now.getTime() - i * 15 * 60 * 1000);
    labels.push(`${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`);
    values.push(22.5 + Math.sin(i / 4) * 0.9 + Math.cos(i / 7) * 0.5);
  }
  return { labels, values };
}

function dummyLuminescenceSeries(): { labels: string[]; ambient: number[]; daylight: number[] } {
  const now = new Date();
  const labels: string[] = [];
  const ambient: number[] = [];
  const daylight: number[] = [];
  const n = 33;
  for (let i = n - 1; i >= 0; i--) {
    const t = new Date(now.getTime() - i * 15 * 60 * 1000);
    labels.push(`${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`);
    ambient.push(460 + Math.sin(i / 3) * 40);
    const centred = (i - (n - 1) / 2) / n;
    daylight.push(Math.max(0, 260 * Math.exp(-8 * centred * centred)));
  }
  return { labels, ambient, daylight };
}

// ---------------------------------------------------------------------
// Lighting zones (overhead fluorescent banks)
// ---------------------------------------------------------------------

interface LightZone {
  id: string; label: string; fixture: string; watts: number; on: boolean;
}
const ZONES: LightZone[] = [
  { id: "north",   label: "Overhead · North bay",   fixture: "30 x T5 fluorescent", watts: 900, on: true  },
  { id: "central", label: "Overhead · Central hall",fixture: "24 x T5 fluorescent", watts: 720, on: true  },
  { id: "south",   label: "Overhead · South bay",   fixture: "30 x T5 fluorescent", watts: 900, on: false },
];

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

  const activeLightsWatts = ZONES.filter((z) => z.on).reduce((s, z) => s + z.watts, 0);
  const activeLightsCount = ZONES.filter((z) => z.on).length;

  root.classList.add("page-overview");
  root.innerHTML = `
    <div class="page-inner">
      <div class="page-header">
        <div>
          <div class="page-sub">Analytics dashboard</div>
          <h2 class="page-title">Electronics Lab overview</h2>
        </div>
        <div class="page-controls">
          <span class="pill pill-ok">All systems operational</span>
          <label class="control">
            <span class="control-label">Sampling</span>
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
              <h3>Lab hall temperature</h3>
              <div class="card-sub">Sensor-array mean · last 8 hours</div>
            </div>
            <span class="pill pill-ok">Normal</span>
          </header>
          <div class="chart-body"><canvas id="chart-temp"></canvas></div>
        </section>

        <section class="card chart-card">
          <header class="card-header">
            <div>
              <h3>Component power draw</h3>
              <div class="card-sub">Top 10 workstations by current draw · Watts</div>
            </div>
            <span class="pill pill-warn" id="pill-total-power">Total: ${(TOTAL_POWER_W / 1000).toFixed(2)} kW</span>
          </header>
          <div class="chart-body"><canvas id="chart-power"></canvas></div>
        </section>
      </div>

      <div class="grid-2">
        <section class="card chart-card">
          <header class="card-header">
            <div>
              <h3>Luminescence levels</h3>
              <div class="card-sub">Overhead vs daylight vs target</div>
            </div>
          </header>
          <div class="chart-body"><canvas id="chart-lux"></canvas></div>
        </section>

        <section class="card">
          <header class="card-header">
            <div>
              <h3>Lighting control</h3>
              <div class="card-sub">Zone-level status and override</div>
            </div>
            <span class="pill pill-info">${activeLightsCount}/${ZONES.length} on · ${activeLightsWatts} W</span>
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
  row.innerHTML = buildKpis().map((k) => `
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
      datasets: [{
        label: "Ambient",
        data: values,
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

function installPowerChart(root: HTMLElement): void {
  const canvas = root.querySelector<HTMLCanvasElement>("#chart-power")!;
  const top = [...WORKSTATIONS].sort((a, b) => b.power_w - a.power_w).slice(0, 10);

  const chart = new Chart(canvas, {
    type: "bar",
    data: {
      labels: top.map((w) => `${w.label} · Position ${w.row}`),
      datasets: [{
        label: "Current draw (W)",
        data: top.map((w) => w.power_w),
        backgroundColor: top.map((w) =>
          w.active ? getCssVar("--accent") : getCssVarAlpha("--text", 0.18),
        ),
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
          borderColor: getCssVar("--ok"),
          borderDash: [6, 6],
          borderWidth: 1.5,
          pointRadius: 0,
        },
        {
          label: "Daylight",
          data: daylight,
          borderColor: getCssVar("--warn"),
          backgroundColor: getCssVarAlpha("--warn", 0.06),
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

function installLightingControl(root: HTMLElement): void {
  const host = root.querySelector<HTMLElement>("#lighting-zones")!;
  host.innerHTML = ZONES.map((z) => `
    <div class="zone-row" data-zone="${z.id}">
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
    const top = [...WORKSTATIONS].sort((a, b) => b.power_w - a.power_w).slice(0, 10);
    const ds = powerChart.data.datasets[0];
    (ds as any).backgroundColor = top.map((w) =>
      w.active ? getCssVar("--accent") : getCssVarAlpha("--text", 0.18),
    );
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
