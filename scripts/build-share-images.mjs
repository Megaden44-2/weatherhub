// Link preview pictures (og:image, 1200x630) in public/share/, drawn with Playwright from the HTML below.
// They hold no numbers that change as cities load, so they only need rebuilding if the design changes.
//   node scripts/build-share-images.mjs
import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";

const OUT = new URL("../public/share/", import.meta.url);
const COLORS = { great: "#7fe3a5", nice: "#d7ec74", fair: "#ffcf6e", poor: "#ff9a76" };

// The brand ring from the site header (worker/pages.js), bigger.
const RING = [["#FF8E72", 18.85], ["#FF8E72", 12.57], ["#FFC46B", 6.28], ["#D9EC72", 0], ["#7FE3A5", -6.28], ["#7FE3A5", -12.57],
  ["#7FE3A5", -18.85], ["#7FE3A5", -25.13], ["#D9EC72", -31.42], ["#FFC46B", -37.7], ["#FF8E72", -43.98], ["#FF8E72", -50.27]]
  .map(([c, o]) => `<circle cx="16" cy="16" r="12" stroke="${c}" stroke-dasharray="4.08 71.32" stroke-dashoffset="${o}"/>`).join("");
const ring = (size) => `<svg width="${size}" height="${size}" viewBox="0 0 32 32" fill="none" stroke-width="5">${RING}</svg>`;

// Illustrative year bars (great, nice, fair, poor days), not any real city's numbers.
const BARS = [[290, 50, 20, 5], [250, 70, 35, 10], [205, 80, 55, 25], [170, 85, 70, 40], [140, 90, 80, 55], [110, 95, 90, 70]];
const bar = ([g, n, f, p], i) => `<div class="bar" style="opacity:${1 - i * 0.12}">${[["great", g], ["nice", n], ["fair", f], ["poor", p]]
  .map(([k, d]) => `<i style="flex:${d};background:${COLORS[k]}"></i>`).join("")}</div>`;

const base = (body) => `<!doctype html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=block" rel="stylesheet">
<style>
  * { box-sizing: border-box; margin: 0; }
  body { width: 1200px; height: 630px; background: radial-gradient(1200px 700px at 85% 0%, #1f2a24 0%, #0f1013 60%); color: #f3f4f6;
    font-family: Inter, sans-serif; padding: 64px 72px; display: flex; flex-direction: column; overflow: hidden; }
  .brand { display: flex; align-items: center; gap: 14px; font-size: 30px; font-weight: 700; letter-spacing: -0.01em; }
  .kicker { color: ${COLORS.great}; font-size: 20px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; margin-top: 40px; }
  h1 { font-size: 64px; line-height: 1.06; font-weight: 700; letter-spacing: -0.02em; margin-top: 14px; max-width: 980px; }
  p { color: #a4a9b4; font-size: 26px; margin-top: 18px; max-width: 900px; line-height: 1.35; }
  .bars { display: flex; flex-direction: column; gap: 12px; margin-top: auto; }
  .bar { display: flex; gap: 3px; height: 18px; border-radius: 9px; overflow: hidden; }
  .foot { display: flex; justify-content: space-between; align-items: center; margin-top: 28px; color: #a4a9b4; font-size: 22px; }
  .foot b { color: #f3f4f6; font-weight: 600; }
  .legend { display: flex; gap: 22px; }
  .legend span { display: inline-flex; align-items: center; gap: 8px; }
  .legend i { width: 14px; height: 14px; border-radius: 4px; display: inline-block; }
</style></head><body>${body}</body></html>`;

const legend = `<div class="legend">${[["great", "Great"], ["nice", "Nice"], ["fair", "Fair"], ["poor", "Poor"]]
  .map(([k, l]) => `<span><i style="background:${COLORS[k]}"></i>${l}</span>`).join("")}</div>`;

const IMAGES = {
  "top-25.png": base(`
    <div class="brand">${ring(40)}fairweather</div>
    <div class="kicker">10 years of daily NOAA weather</div>
    <h1>The 25 US cities with the most great weather days</h1>
    <div class="bars" style="margin-top:auto">${BARS.slice(0, 4).map(bar).join("")}</div>
    <div class="foot">${legend}<b>fairweather.megaden.cc/top-25</b></div>`),
  "fairweather.png": base(`
    <div class="brand">${ring(40)}fairweather</div>
    <h1 style="margin-top:56px">What the weather is like all year, anywhere in the US</h1>
    <p>Temperature, rain, humidity, wind, clouds and a nice weather score for every day of the year, from 10 years of NOAA data.</p>
    <div class="bars">${BARS.slice(0, 2).map(bar).join("")}</div>
    <div class="foot">${legend}<b>fairweather.megaden.cc</b></div>`),
};

await mkdir(OUT, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
for (const [name, html] of Object.entries(IMAGES)) {
  await page.setContent(html, { waitUntil: "networkidle" });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: new URL(name, OUT).pathname });
  console.log("wrote", name);
}
await browser.close();
