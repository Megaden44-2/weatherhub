// Estimated pollen through the year, from a place's own average weather. There's no free US pollen
// history, so this models the three main seasons the way allergy-station research describes them
// (Lo et al. 2019, "Pollen calendars and maps of allergenic pollen in North America", Aerobiologia):
// - Trees bloom as spring warmth builds up: earlier and longer the farther south, peaking about
//   250 growing degree days (base 5 °C) into the year.
// - Grass follows in late spring and summer, wherever it's mild and not too dry. Very hot summers
//   pause it, so warm places get a spring and a fall season.
// - Weeds (mostly ragweed) bloom by day length from mid August and stop at the first frost. They're
//   worst where summers are warm and humid, and rare along the cool Pacific coast.
// Rainy spells wash some pollen out of the air. Levels run 0 to 10: under 1.5 none, 1.5 low,
// 4 moderate, 7 high, 9 very high. Shared by the Worker and the page.

const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const bell = (x, mid, width) => Math.exp(-(((x - mid) / width) ** 2));

export const POLLEN_LEVELS = [
  { to: 1.5, label: "None" },
  { to: 4, label: "Low" },
  { to: 7, label: "Moderate" },
  { to: 9, label: "High" },
  { to: Infinity, label: "Very high" },
];
export const pollenLevel = (v) => (POLLEN_LEVELS.find((b) => v < b.to) ?? POLLEN_LEVELS[4]).label;
export const POLLEN_TYPES = { tree: "Tree", grass: "Grass", weed: "Ragweed" }; // weed: mostly ragweed

// days: { hi, lo, dew, wet } on a 365-day calendar (°C and %). Returns { tree, grass, weed, total }.
export function estimatePollen(days) {
  const n = days.hi.length;
  const mean = days.hi.map((h, i) => (h + days.lo[i]) / 2);
  // Growing degree days (base 5 °C) from Jan 1.
  const gdd = [];
  let sum = 0;
  for (let i = 0; i < n; i++) gdd.push((sum += Math.max(0, mean[i] - 5)));

  // Summer warmth and humidity set how bad ragweed gets (July average).
  const july = (arr) => arr.slice(181, 212).reduce((a, b) => a + b, 0) / 31;
  const weedStrength = clamp((july(mean) - 18) / 6) * clamp((july(days.dew) - 9) / 7) * clamp(july(days.wet) / 15);
  // First frost after midsummer, or the end of October.
  let frost = 304;
  for (let i = 213; i < n; i++) if (days.lo[i] <= 0) { frost = i; break; }
  // Tree season centers on the day spring warmth reaches about 250 degree days, but no earlier
  // than late February (trees still wait for lengthening days). Mild winters spread it out,
  // from winter cedar in the South to spring oaks.
  let treeDay = gdd.findIndex((g) => g >= 250);
  if (treeDay < 0) treeDay = 160;
  treeDay = Math.max(55, treeDay);
  const winter = (mean[0] + mean[15] + mean[30] + mean[n - 15]) / 4;
  const treeWidth = 28 + clamp((winter - 3) / 12) * 30;

  const out = { tree: [], grass: [], weed: [], total: [] };
  for (let i = 0; i < n; i++) {
    const rain = 1 - 0.35 * clamp((days.wet[i] ?? 0) / 100);
    const tree = 9.5 * bell(i, treeDay, treeWidth) * clamp((mean[i] + 2) / 8);
    const moist = 0.45 + 0.55 * clamp(((days.wet[i] ?? 0) + days.dew[i]) / 30);
    const grass = gdd[i] > 300 ? 7 * bell(mean[i], 20, 7) * moist * clamp((gdd[i] - 300) / 250) : 0;
    const ramp = clamp((i - 212) / 30) * clamp((frost - i) / 10);
    const weed = 8.5 * weedStrength * ramp * (i > 250 ? bell(i, 250, 45) : 1);
    const parts = [tree * rain, grass * rain, weed * rain].sort((a, b) => b - a);
    out.tree.push(tree * rain);
    out.grass.push(grass * rain);
    out.weed.push(weed * rain);
    out.total.push(Math.min(10, parts[0] + 0.3 * parts[1] + 0.15 * parts[2]));
  }
  for (const k of Object.keys(out)) out[k] = out[k].map((v) => Math.round(v * 10) / 10);
  return out;
}
