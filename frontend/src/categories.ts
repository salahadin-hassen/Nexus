/**
 * Category colours, tuned for a dark background at similar lightness so no
 * category shouts. Starlink, by far the largest, gets the quietest colour so
 * its shells read as structure rather than noise.
 */
export const CATEGORY_COLORS: Record<string, string> = {
  stations: "#ff8a65",
  navigation: "#7fd4a8",
  weather: "#6ec6ff",
  science: "#c3a5ff",
  earth: "#b6d96c",
  iridium: "#e9dfb4",
  oneweb: "#ff9ec7",
  starlink: "#8e9dbf",
  geo: "#5ed3d1",
  bright: "#eef2f7",
};

export function categoryColor(key: string): string {
  return CATEGORY_COLORS[key] ?? "#cfd8e3";
}

/** Point size in CSS pixels; stations are drawn larger so they can be found. */
export function categorySize(key: string): number {
  if (key === "stations") return 6;
  if (key === "starlink" || key === "oneweb") return 2.6;
  return 3.6;
}
