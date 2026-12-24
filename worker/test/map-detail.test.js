import assert from "node:assert/strict";
import { test } from "node:test";
import { detailField, heightIn, slopes, spread, tileAt, tileLat, tileLng, valueAtHeight } from "../../public/map-detail.js";

const rows = 12;
const cols = 14;
const box = { north: 41, south: 40, west: -106, east: -105 };
const grid = (f) => Float32Array.from({ length: rows * cols }, (_, i) => f(Math.floor(i / cols), i % cols));
const elev = grid((r, c) => 1500 + 400 * Math.sin(r * 1.3) + 300 * Math.cos(c * 0.9));
const [lng, lat] = [-105.5, 40.5];

test("a layer that cools with height reads colder on a peak and warmer in a valley", () => {
  const f = detailField({ vals: elev.map((h) => 20 - 0.0065 * h), rows, cols, box, elev, steady: 1 });
  for (const h of [800, 1500, 3000]) assert.ok(Math.abs(valueAtHeight(f, lng, lat, h) - (20 - 0.0065 * h)) < 0.05);
});

test("a cold-air valley stays colder than the slopes above it", () => {
  const f = detailField({ vals: elev.map((h) => 0.004 * h), rows, cols, box, elev });
  assert.ok(valueAtHeight(f, lng, lat, 1000) < valueAtHeight(f, lng, lat, 2000));
});

test("flat land, no heights and unknown heights keep the smooth value", () => {
  const vals = grid((r, c) => r + c);
  const flat = detailField({ vals, rows, cols, box, elev: grid(() => 200) });
  const none = detailField({ vals, rows, cols, box, elev: null });
  assert.equal(valueAtHeight(flat, lng, lat, 900), valueAtHeight(none, lng, lat, 900));
  const hilly = detailField({ vals, rows, cols, box, elev });
  assert.equal(valueAtHeight(hilly, lng, lat, null), valueAtHeight(none, lng, lat, null));
});

test("values stay within the layer's limits", () => {
  const f = detailField({ vals: elev.map((h) => h / 100), rows, cols, box, elev, sqrt: true, min: 0, max: 30 });
  assert.equal(valueAtHeight(f, lng, lat, 90000), 30);
  assert.equal(valueAtHeight(f, lng, lat, 0) >= 0, true);
});

test("squares next to the data are filled, and count only on US land", () => {
  const { v, edge } = spread(Float32Array.from([NaN, NaN, NaN, NaN, 4, NaN, NaN, NaN, NaN, NaN]), 1, 10, 2);
  assert.deepEqual([...v].map((x) => (Number.isNaN(x) ? null : x)), [null, null, 4, 4, 4, 4, 4, null, null, null]);
  assert.deepEqual([...edge], [0, 0, 1, 1, 0, 1, 1, 0, 0, 0]);
  const f = detailField({ vals: grid((r, c) => (c < 7 ? 5 : NaN)), rows, cols, box, elev: null });
  const shore = -106 + 7.5 / 14;
  assert.equal(valueAtHeight(f, shore, lat, 0, () => true), 5);
  assert.ok(Number.isNaN(valueAtHeight(f, shore, lat, 0, () => false)));
  assert.ok(Number.isNaN(valueAtHeight(f, -105.1, lat, 0, () => true)));
});

test("the change with height is the regression over the squares nearby", () => {
  const vals = grid((r, c) => Math.sin(r * c) * 3 + r);
  const got = slopes(vals, elev, rows, cols, 150);
  for (const [r, c] of [[0, 0], [5, 6], [11, 13]]) {
    const zs = [];
    const vs = [];
    for (let y = Math.max(0, r - 3); y <= Math.min(rows - 1, r + 3); y++)
      for (let x = Math.max(0, c - 3); x <= Math.min(cols - 1, c + 3); x++) zs.push(elev[y * cols + x]), vs.push(vals[y * cols + x]);
    const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
    const [mz, mv] = [mean(zs), mean(vs)];
    const want = mean(zs.map((z, i) => (z - mz) * (vs[i] - mv))) / (mean(zs.map((z) => (z - mz) ** 2)) + 150 ** 2);
    assert.ok(Math.abs(got[r * cols + c] - want) < 1e-6);
  }
});

test("tile coordinates round-trip, and heights blend between pixels", () => {
  const [x, y] = tileAt(8, lng, lat);
  assert.ok(Math.abs(tileLng(8, x) - lng) < 1e-9 && Math.abs(tileLat(8, y) - lat) < 1e-9);
  const t = Float32Array.from({ length: 65536 }, (_, i) => i % 256);
  assert.equal(heightIn(t, 10.5, 40), 10);
  assert.equal(heightIn(t, 11, 40), 10.5);
  assert.equal(heightIn(t, 256, 256), 255);
});
