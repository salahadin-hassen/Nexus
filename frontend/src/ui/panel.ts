import { categoryColor } from "../categories";
import { fmtInt } from "../format";
import type { Satellite } from "../orbit/satellite";
import type { CategoryInfo } from "../types";
import { byId, h } from "./dom";

const ROW_HEIGHT = 52;
const OVERSCAN = 6;

export interface PanelCallbacks {
  onSelect(index: number): void;
  onVisibilityChange(visible: Uint8Array): void;
}

/** Search, category toggles, and a virtualised list of satellites. */
export class Panel {
  private shown = new Set<string>();
  private query = "";
  private order: number[]; // satellite indices, in list order
  private filtered: number[] = [];
  private selected: number | null = null;
  private list = byId("list");
  private spacer = h("div", { class: "list-spacer" });
  private rows = h("div", { class: "list-rows" });
  private summary = byId("list-summary");
  private categoryOrder: Map<string, number>;

  constructor(
    private satellites: Satellite[],
    private categories: CategoryInfo[],
    private cb: PanelCallbacks,
  ) {
    this.categoryOrder = new Map(categories.map((c, i) => [c.key, i]));
    categories.forEach((c) => c.count > 0 && this.shown.add(c.key));
    this.order = satellites
      .map((_, i) => i)
      .sort((a, b) => {
        const ca = this.categoryOrder.get(satellites[a].omm.CATEGORY) ?? 99;
        const cb2 = this.categoryOrder.get(satellites[b].omm.CATEGORY) ?? 99;
        return ca - cb2 || satellites[a].name.localeCompare(satellites[b].name, "en", { numeric: true });
      });

    this.list.append(this.spacer);
    this.spacer.append(this.rows);
    this.list.addEventListener("scroll", () => this.renderRows(), { passive: true });
    new ResizeObserver(() => this.renderRows()).observe(this.list);

    const search = byId<HTMLInputElement>("search");
    search.addEventListener("input", () => {
      this.query = search.value.trim().toLowerCase();
      this.list.scrollTop = 0;
      this.refilter();
    });
    search.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && this.filtered.length > 0) this.cb.onSelect(this.filtered[0]);
    });

    this.renderCategories();
    this.refilter();
    this.emitVisibility();
  }

  private renderCategories(): void {
    const box = byId("categories");
    box.replaceChildren(
      ...this.categories
        .filter((c) => c.count > 0)
        .map((c) => {
          const swatch = h("span", { class: "swatch", "aria-hidden": "true" });
          swatch.style.setProperty("--swatch", categoryColor(c.key));
          const btn = h(
            "button",
            {
              type: "button",
              class: "chip",
              "aria-pressed": String(this.shown.has(c.key)),
              "data-key": c.key,
              title: `Show or hide ${c.label}`,
            },
            swatch,
            h("span", { class: "chip-label" }, c.label),
            h("span", { class: "chip-count" }, fmtInt(c.count)),
          );
          btn.addEventListener("click", () => {
            if (this.shown.has(c.key)) this.shown.delete(c.key);
            else this.shown.add(c.key);
            btn.setAttribute("aria-pressed", String(this.shown.has(c.key)));
            this.refilter();
            this.emitVisibility();
          });
          return btn;
        }),
    );
  }

  private emitVisibility(): void {
    const visible = new Uint8Array(this.satellites.length);
    this.satellites.forEach((s, i) => (visible[i] = this.shown.has(s.omm.CATEGORY) ? 1 : 0));
    this.cb.onVisibilityChange(visible);
  }

  private matches(s: Satellite): boolean {
    if (!this.shown.has(s.omm.CATEGORY)) return false;
    const q = this.query;
    if (!q) return true;
    return s.searchName.includes(q) || String(s.norad).startsWith(q) || s.omm.OBJECT_ID.toLowerCase().startsWith(q);
  }

  private refilter(): void {
    this.filtered = this.order.filter((i) => this.matches(this.satellites[i]));
    if (this.query) {
      const q = this.query;
      const rank = (s: Satellite) => (s.searchName === q || String(s.norad) === q ? 0 : s.searchName.startsWith(q) ? 1 : 2);
      this.filtered.sort((a, b) => {
        const sa = this.satellites[a];
        const sb = this.satellites[b];
        return rank(sa) - rank(sb) || sa.norad - sb.norad;
      });
    }
    this.spacer.style.setProperty("height", `${this.filtered.length * ROW_HEIGHT}px`);
    const n = this.filtered.length;
    if (n === 0) {
      this.summary.textContent = this.shown.size === 0
        ? "Every category is hidden. Turn one on above to list its satellites."
        : `Nothing matches “${this.query}”. Try a shorter name or a NORAD number.`;
    } else {
      this.summary.textContent = `${fmtInt(n)} ${n === 1 ? "satellite" : "satellites"}`;
    }
    this.renderRows();
  }

  setSelected(index: number | null): void {
    this.selected = index;
    this.renderRows();
  }

  /** Scroll the list so the selected satellite is in view. */
  reveal(index: number): void {
    const pos = this.filtered.indexOf(index);
    if (pos < 0) return;
    const top = pos * ROW_HEIGHT;
    if (top < this.list.scrollTop || top > this.list.scrollTop + this.list.clientHeight - ROW_HEIGHT) {
      this.list.scrollTop = top - this.list.clientHeight / 3;
    }
  }

  private renderRows(): void {
    const first = Math.max(0, Math.floor(this.list.scrollTop / ROW_HEIGHT) - OVERSCAN);
    const last = Math.min(this.filtered.length, Math.ceil((this.list.scrollTop + this.list.clientHeight) / ROW_HEIGHT) + OVERSCAN);
    const label = new Map(this.categories.map((c) => [c.key, c.label]));
    const rows: HTMLElement[] = [];
    for (let k = first; k < last; k++) {
      const i = this.filtered[k];
      const s = this.satellites[i];
      const swatch = h("span", { class: "swatch", "aria-hidden": "true" });
      swatch.style.setProperty("--swatch", categoryColor(s.omm.CATEGORY));
      const row = h(
        "button",
        {
          type: "button",
          role: "listitem",
          class: "row",
          "aria-current": i === this.selected ? "true" : null,
          onclick: () => this.cb.onSelect(i),
        },
        swatch,
        h("span", { class: "row-name" }, s.name),
        h("span", { class: "row-meta" }, `${label.get(s.omm.CATEGORY) ?? s.omm.CATEGORY}, NORAD ${s.norad}`),
      );
      row.style.setProperty("transform", `translateY(${k * ROW_HEIGHT}px)`);
      rows.push(row);
    }
    this.rows.replaceChildren(...rows);
  }
}
