// Draws public/data/map/us.svg: the lower 48 with gaps between the states, in the map's own projection. The map page
// shimmers through it while the real map loads (.map-ghost in map.css), so it must fill VIEWS.conus in map.js exactly.
// Run in a folder with the three packages: npm i us-atlas@3 topojson-client topojson-simplify, then
//   node build-map-ghost.mjs path/to/public/data/map/us.svg
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
const require = createRequire(`${process.cwd()}/`);
const { feature } = require("topojson-client");
const { presimplify, simplify } = require("topojson-simplify");

const [W, S, E, N] = [-124.7, 24.5, -66.9, 49.4];
const merc = (lat) => (Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) * 180) / Math.PI;
const WIDTH = 1000;
const k = WIDTH / (E - W);
const height = Math.round((merc(N) - merc(S)) * k);
const topo = simplify(presimplify(JSON.parse(readFileSync(require.resolve("us-atlas/states-10m.json")))), 0.012);
const skip = new Set(["02", "15", "60", "66", "69", "72", "78"]);
let d = "";
for (const f of feature(topo, topo.objects.states).features) {
  if (skip.has(f.id)) continue;
  const polys = f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates;
  for (const [ring] of polys) {
    const pts = ring.map(([x, y]) => [Math.round((x - W) * k), Math.round((merc(N) - merc(y)) * k)]);
    const line = pts.filter((p, i) => !i || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
    const xs = line.map((p) => p[0]), ys = line.map((p) => p[1]);
    if (line.length < 4 || Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys) < 8) continue; // specks
    let at = line[0];
    d += `M${at}l${line.slice(1, -1).map((p) => { const s = [p[0] - at[0], p[1] - at[1]].join(" "); at = p; return s; }).join(" ")}z`;
  }
}
d = d.replace(/ -/g, "-").replace(/,/g, " ");
writeFileSync(process.argv[2],
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}"><mask id="m" maskUnits="userSpaceOnUse" x="-20" y="-20" width="${WIDTH + 40}" height="${height + 40}"><path id="p" d="${d}" fill="#fff" stroke="#000" stroke-width="1.6" stroke-linejoin="round"/></mask><rect x="-20" y="-20" width="${WIDTH + 40}" height="${height + 40}" mask="url(#m)"/></svg>\n`);
console.log(height, d.length);
