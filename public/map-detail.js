// The zoomed-in map: carries each grid square's value (3 to 5 miles across) to the hills and valleys inside it.
//
// Around every square, how the layer changes with height is measured from the squares nearby (a regression on
// their average heights, public/data/map/<region>/elev.png), so a cold-air pool in a valley comes out as such:
// nothing assumes that higher is colder. Each spot then gets the smooth value there plus that change times how
// far it sits above or below its square's average. Flat land keeps the smooth value.
// Checked 12/2026 against 744 NOAA stations standing 100 m or more off their square's average: highs miss by
// 0.8 °C instead of 1.3, rain and snow by 12 to 18% less, lows by the same. Clouds got worse, and gusts and air
// quality are blended from distant stations, so map.js leaves those smooth.

const REACH = 3; // squares each way that the change with height is measured over
const TERRAIN = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium"; // Mapzen terrain tiles, open data on AWS
export const TERRAIN_PX = 256;

// Sums over a (2 * REACH + 1)-square window around each cell.
function windowSum(a, rows, cols) {
  const across = new Float64Array(a.length);
  for (let r = 0; r < rows; r++) {
    let s = 0;
    for (let c = 0; c < REACH; c++) s += a[r * cols + c];
    for (let c = 0; c < cols; c++) {
      if (c + REACH < cols) s += a[r * cols + c + REACH];
      if (c > REACH) s -= a[r * cols + c - REACH - 1];
      across[r * cols + c] = s;
    }
  }
  const out = new Float64Array(a.length);
  const s = new Float64Array(cols);
  for (let r = 0; r < REACH; r++) for (let c = 0; c < cols; c++) s[c] += across[r * cols + c];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (r + REACH < rows) s[c] += across[(r + REACH) * cols + c];
      if (r > REACH) s[c] -= across[(r - REACH - 1) * cols + c];
      out[r * cols + c] = s[c];
    }
  }
  return out;
}

// The layer's change per meter of height around each cell. steady (m) holds it near zero where the land is
// too flat to tell.
export function slopes(v, elev, rows, cols, steady) {
  const n = new Float64Array(v.length);
  const sz = new Float64Array(v.length);
  const sv = new Float64Array(v.length);
  const szz = new Float64Array(v.length);
  const szv = new Float64Array(v.length);
  for (let i = 0; i < v.length; i++) {
    if (Number.isNaN(v[i])) continue;
    n[i] = 1;
    sz[i] = elev[i];
    sv[i] = v[i];
    szz[i] = elev[i] * elev[i];
    szv[i] = elev[i] * v[i];
  }
  const [N, Z, V, ZZ, ZV] = [n, sz, sv, szz, szv].map((a) => windowSum(a, rows, cols));
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) {
    if (N[i] < 0.5) continue;
    const mz = Z[i] / N[i];
    out[i] = (ZV[i] / N[i] - (mz * V[i]) / N[i]) / (Math.max(0, ZZ[i] / N[i] - mz * mz) + steady * steady);
  }
  return out;
}

// Copy of v with `rings` more squares around its edge, each the average of its neighbours: the shore inside a
// square that counted as water still gets a value. edge marks the added squares.
export function spread(v, rows, cols, rings) {
  let cur = v;
  const edge = new Uint8Array(v.length);
  for (let k = 0; k < rings; k++) {
    const next = Float32Array.from(cur);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        if (!Number.isNaN(cur[i])) continue;
        let s = 0;
        let n = 0;
        for (let y = Math.max(0, r - 1); y <= Math.min(rows - 1, r + 1); y++) {
          for (let x = Math.max(0, c - 1); x <= Math.min(cols - 1, c + 1); x++) {
            const u = cur[y * cols + x];
            if (!Number.isNaN(u)) [s, n] = [s + u, n + 1];
          }
        }
        if (n) [next[i], edge[i]] = [s / n, 1];
      }
    }
    cur = next;
  }
  return { v: cur, edge };
}

// Everything needed to read a region's values at any spot and height.
//   vals, rows, cols  the grid (NaN = no data), covering box { north, south, west, east }
//   elev              average height of each square (m), or null for a layer that heights don't sharpen
//   sqrt              work in square roots (rain, snow: a few very wet squares among many dry ones)
//   steady            see slopes()
//   min, max          the layer's possible values
export function detailField({ vals, rows, cols, box, elev, sqrt = false, steady = 150, min = -Infinity, max = Infinity, rings = 1 }) {
  const src = sqrt ? vals.map((x) => Math.sqrt(Math.max(0, x))) : vals;
  const { v, edge } = spread(src, rows, cols, rings);
  return { v, edge, rows, cols, box, elev, slope: elev && slopes(src, elev, rows, cols, steady), sqrt, min, max };
}

const near = (f, lng, lat) => {
  const y = ((f.box.north - lat) / (f.box.north - f.box.south)) * f.rows;
  const x = ((lng - f.box.west) / (f.box.east - f.box.west)) * f.cols;
  return [x, y];
};

// The value at a spot, height z in meters (null = unknown: the smooth value). NaN where the grid has nothing;
// with inside(), a square that spread() added counts only where inside() says it's US land.
export function valueAtHeight(f, lng, lat, z, inside) {
  const [x, y] = near(f, lng, lat);
  const { rows, cols, v } = f;
  if (x < 0 || y < 0 || x >= cols || y >= rows) return NaN;
  const own = (y | 0) * cols + (x | 0);
  if (Number.isNaN(v[own]) || (f.edge[own] && inside && !inside())) return NaN;
  const c0 = Math.floor(x - 0.5);
  const r0 = Math.floor(y - 0.5);
  const tx = x - 0.5 - c0;
  const ty = y - 0.5 - r0;
  let w = 0;
  let sv = 0;
  let sb = 0;
  let sz = 0;
  for (let k = 0; k < 4; k++) {
    const r = r0 + (k >> 1);
    const c = c0 + (k & 1);
    if (r < 0 || c < 0 || r >= rows || c >= cols) continue;
    const i = r * cols + c;
    if (Number.isNaN(v[i])) continue;
    const q = (k >> 1 ? ty : 1 - ty) * (k & 1 ? tx : 1 - tx);
    w += q;
    sv += q * v[i];
    if (f.slope) {
      sb += q * f.slope[i];
      sz += q * f.elev[i];
    }
  }
  if (!w) return NaN;
  let out = sv / w;
  if (f.slope && z != null) out += (sb / w) * (Math.max(0, z) - sz / w);
  if (f.sqrt) out = Math.max(0, out) ** 2;
  return Math.min(f.max, Math.max(f.min, out));
}

// ---------- terrain ----------
const terrain = new Map(); // "z/x/y" -> Promise<Float32Array | null>, heights in meters
export function terrainTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  let hit = terrain.get(key);
  if (hit) terrain.delete(key); // back in as the newest
  else {
    hit = (async () => {
      const res = await fetch(`${TERRAIN}/${key}.png`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`terrain ${res.status}`);
      // Heights are packed in the colours, so the browser must not adjust them.
      const img = await createImageBitmap(await res.blob(), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
      const ctx = new OffscreenCanvas(TERRAIN_PX, TERRAIN_PX).getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      const px = ctx.getImageData(0, 0, TERRAIN_PX, TERRAIN_PX).data;
      const out = new Float32Array(TERRAIN_PX * TERRAIN_PX);
      for (let i = 0; i < out.length; i++) out[i] = Math.max(0, px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768);
      return out;
    })().catch(() => {
      terrain.delete(key); // try again next time; this time the smooth values do
      return null;
    });
  }
  terrain.set(key, hit);
  if (terrain.size > 60) terrain.delete(terrain.keys().next().value);
  return hit;
}

// Height at a tile's pixel coordinates (0 to 256), blended from the 4 pixels around it.
export function heightIn(t, x, y) {
  const last = TERRAIN_PX - 1;
  const fx = Math.min(last, Math.max(0, x - 0.5));
  const fy = Math.min(last, Math.max(0, y - 0.5));
  const c = Math.min(last - 1, fx | 0);
  const r = Math.min(last - 1, fy | 0);
  const tx = fx - c;
  const ty = fy - r;
  const i = r * TERRAIN_PX + c;
  return (t[i] * (1 - tx) + t[i + 1] * tx) * (1 - ty) + (t[i + TERRAIN_PX] * (1 - tx) + t[i + TERRAIN_PX + 1] * tx) * ty;
}

export const tileLng = (z, x) => (x / 2 ** z) * 360 - 180;
export const tileLat = (z, y) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;
export function tileAt(z, lng, lat) {
  const n = 2 ** z;
  return [((lng + 180) / 360) * n, ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * n];
}
