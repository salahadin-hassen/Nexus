/**
 * "About" in the satellite card: a picture, what the satellite is, and catalog
 * facts. Text and pictures come from Wikipedia and Wikimedia Commons, so each
 * is credited with its author and licence and links back to its source.
 */
import { fmtInt } from "../format";
import type { SatInfo } from "../types";
import { h } from "./dom";

const DATE = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function date(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const t = Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(t) ? DATE.format(t) : iso;
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function external(href: string, text: string): HTMLAnchorElement {
  return h("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);
}

function fact(label: string, value: string | null | undefined, wide = false): HTMLElement | null {
  return value ? h("div", { class: wide ? "wide" : null }, h("dt", {}, label), h("dd", {}, value)) : null;
}

export function aboutLoading(): HTMLElement {
  return h("section", { class: "about", "aria-label": "About this satellite", "aria-busy": "true" }, h("p", { class: "note" }, "Looking up this satellite…"));
}

/** The filled section, or null when there is nothing to say. */
export function aboutSection(info: SatInfo, name: string): HTMLElement | null {
  const { catalog: c, about: a, image: img } = info;
  if (!c && !a && !img) return null;

  const photo = img
    ? h(
        "figure",
        { class: "about-photo" },
        h("img", {
          src: img.url,
          alt: `Photo of ${a?.name ?? name}`,
          width: img.width ?? undefined,
          height: img.height ?? undefined,
          loading: "lazy",
          decoding: "async",
        }),
        h(
          "figcaption",
          {},
          img.author ? `${img.author}` : "Unknown author",
          img.license ? ", " : "",
          img.license && img.license_url ? external(img.license_url, img.license) : img.license ?? "",
          img.source_url ? h("span", {}, " · ", external(img.source_url, "Wikimedia Commons")) : null,
        ),
      )
    : null;

  const typeStatus = c ? (c.status === "Unknown" ? c.object_type : `${c.object_type}, ${c.status.toLowerCase()}`) : null;
  const operators = a?.operators.length ? a.operators.join(", ") : null;
  const builders = a?.manufacturers.length ? a.manufacturers.join(", ") : null;
  const facts = [
    fact("Type", typeStatus),
    fact("Owner", c?.owner),
    fact("Launched", date(c?.launch_date ?? a?.launched)),
    fact("Mass", a?.mass_kg ? `${fmtInt(a.mass_kg)} kg` : null),
    fact("Operated by", operators, true),
    fact("Built by", builders, true),
    fact("Launch site", c?.launch_site, true),
    fact("Re-entered", date(c?.decay_date)),
  ].filter((f): f is HTMLElement => f !== null);

  const sources = [
    c ? external(`https://celestrak.org/satcat/table-satcat.php?CATNR=${info.norad}`, "CelesTrak") : null,
    a ? external(a.wikidata_url, "Wikidata") : null,
  ].filter((s): s is HTMLAnchorElement => s !== null);

  return h(
    "section",
    { class: "about", "aria-label": "About this satellite" },
    photo,
    a?.description ? h("p", { class: "about-desc" }, sentence(a.description)) : null,
    a?.summary
      ? h(
          "div",
          { class: "about-summary" },
          h("p", {}, a.summary),
          a.article_url ? h("p", { class: "about-more" }, external(a.article_url, "Read more on Wikipedia"), " (CC BY-SA)") : null,
        )
      : null,
    facts.length ? h("dl", { class: "facts about-facts" }, ...facts) : null,
    sources.length
      ? h("p", { class: "about-source" }, "Facts from ", ...sources.flatMap((s, i) => (i ? [" and ", s] : [s])), ".")
      : null,
  );
}
