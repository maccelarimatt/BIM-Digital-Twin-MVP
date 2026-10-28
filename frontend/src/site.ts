/**
 * Which digital twin this browser shows: the electronics lab, or the
 * visible-light sensing (VLC) room. The choice is made on a startup screen
 * and remembered per browser; "Switch twin" in the header returns to it.
 *
 * Set `available: false` on a twin to list it as unavailable. Each twin
 * needs its own hotspot (see README): the lab's smart plugs join
 * BidvestTwinLab, the VLC room's ESPs join LNS-2.4G, and the Pi's single
 * Wi-Fi chip runs one at a time. Both twins are always in the site; the
 * hotspot run.sh starts decides which one has live hardware.
 */

export type Site = "lab" | "vlc";

interface SiteInfo {
  title: string;
  summary: string;
  available: boolean;
  unavailableNote?: string;
}

export const SITES: Record<Site, SiteInfo> = {
  vlc: {
    title: "VLC Room",
    summary: "Ceiling LED transmitters and wall photodiodes, with live "
           + "light-sensing position of one person.",
    available: true,
  },
  lab: {
    title: "Electronics Lab",
    summary: "The main hall, its 90 workstations and their smart plugs, "
           + "with ambient sensors and the lab camera.",
    available: true,
  },
};

const KEY = "twin.site";

/** The remembered twin, or null when the chooser should be shown. */
export function savedSite(): Site | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw && raw in SITES && SITES[raw as Site].available) return raw as Site;
  } catch {
    // Blocked storage: ask every time.
  }
  return null;
}

function saveSite(site: Site | null): void {
  try {
    if (site) localStorage.setItem(KEY, site);
    else localStorage.removeItem(KEY);
  } catch {
    // Blocked storage: the choice lasts for this page load only.
  }
}

/** Forget the choice and reload into the chooser. */
export function switchSite(): void {
  saveSite(null);
  location.hash = "";
  location.reload();
}

/** Full-page startup screen. Resolves once a twin is picked. */
export function chooseSite(container: HTMLElement): Promise<Site> {
  const order: Site[] = ["lab", "vlc"];
  container.innerHTML = `
    <div class="site-chooser">
      <img class="brand-logo" src="/bidvest-logo.png"
           alt="Bidvest Facilities Management" width="180" height="40">
      <h1 class="page-title">
        <span class="page-title-light">Digital Twin</span>
        <span class="page-title-bold">Choose a twin</span>
      </h1>
      <div class="site-options">
        ${order.map((site) => {
          const s = SITES[site];
          return `
            <button class="site-option" type="button" data-site="${site}"
                    ${s.available ? "" : "disabled aria-disabled=\"true\""}>
              <span class="site-option-title">${s.title}</span>
              <span class="site-option-summary">${s.summary}</span>
              ${s.available ? "" : `<span class="pill pill-neutral">${s.unavailableNote}</span>`}
            </button>`;
        }).join("")}
      </div>
    </div>`;
  return new Promise((resolve) => {
    container.querySelectorAll<HTMLButtonElement>(".site-option:not([disabled])").forEach((btn) => {
      btn.addEventListener("click", () => {
        const site = btn.dataset.site as Site;
        saveSite(site);
        container.innerHTML = "";
        resolve(site);
      });
    });
  });
}
