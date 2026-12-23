// Feels like and UV for scripts/build-live-grid.py, by the same formulas as a zip's live view (worker/nws.js),
// so the map and the pages agree. Reads and writes raw float32 grids; NaN = no data.
// Usage: node scripts/live-feels-uv.mjs DIR   (DIR has job.json: [{ name, time, rows, cols, north, south, west, east }])
import { readFileSync, writeFileSync } from "node:fs";
import { feelsLike, uvAt } from "../worker/nws.js";

const dir = process.argv[2];
const read = (name) => {
  const b = readFileSync(`${dir}/${name}.f32`);
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
};
for (const r of JSON.parse(readFileSync(`${dir}/job.json`))) {
  const [temp, dew, wind, cloud, height] = ["temp", "dew", "wind", "cloud", "height"].map((k) => read(`${r.name}-${k}`));
  const feels = new Float32Array(temp.length).fill(NaN);
  const uv = new Float32Array(temp.length).fill(NaN);
  for (let i = 0; i < temp.length; i++) {
    if (Number.isNaN(temp[i])) continue;
    const lat = r.north - ((Math.floor(i / r.cols) + 0.5) * (r.north - r.south)) / r.rows;
    const lon = r.west + (((i % r.cols) + 0.5) * (r.east - r.west)) / r.cols;
    feels[i] = feelsLike(temp[i], dew[i], wind[i]);
    uv[i] = uvAt(r.time, lat, lon, height[i], cloud[i]) ?? NaN;
  }
  writeFileSync(`${dir}/${r.name}-feels.f32`, Buffer.from(feels.buffer));
  writeFileSync(`${dir}/${r.name}-uv.f32`, Buffer.from(uv.buffer));
}
