import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, moonPhase, plainSky, skyColors } from "../../public/sky.js";
import { weather } from "../../public/live.js";

const at = (time, code, extra = {}) => ({
  time: `2026-12-22T${time}`,
  current: { code, cloud: 10, wind: 10, dir: 270, isDay: time > "07:15" && time < "16:22" ? 1 : 0, ...extra },
  days: { sunrise: ["2026-12-22T07:15"], sunset: ["2026-12-22T16:22"] },
});
const sky = (live) => describe(live, weather(live.current.code).kind);

test("the sky follows the conditions and the time of day", () => {
  assert.equal(sky(at("12:00", 0)).sky, "day");
  assert.equal(sky(at("16:10", 0)).sky, "dusk");
  assert.equal(sky(at("22:00", 0)).sky, "night");
  assert.equal(sky(at("12:00", 3, { cloud: 100 })).sky, "cloudyDay");
  assert.equal(sky(at("12:00", 3, { cloud: 75 })).sky, "cloudyDay"); // reads "Cloudy", so no sun
  assert.equal(sky(at("12:00", 63)).sky, "rainDay");
  assert.equal(sky(at("22:00", 73)).sky, "snowNight");
  for (const code of [0, 2, 3, 45, 53, 65, 75, 95]) {
    for (const time of ["07:20", "12:00", "22:00"]) assert.equal(skyColors(sky(at(time, code, { cloud: null, wind: null, dir: null }))).length, 3);
  }
});

test("clouds and rain blow the way the wind does", () => {
  assert.equal(sky(at("12:00", 63, { dir: 270 })).blow, 1);
  assert.equal(sky(at("12:00", 63, { dir: 90 })).blow, -1);
});

test("moon phases match the almanac", () => {
  assert.ok(Math.abs(moonPhase("2024-04-08T12:00") - 0.5) > 0.46); // new moon (solar eclipse)
  assert.ok(Math.abs(moonPhase("2025-03-14T12:00") - 0.5) < 0.04); // full moon (lunar eclipse)
});

test("the loading sky is light by day and dark by night", () => {
  assert.equal(plainSky(41.9, -87.6, Date.UTC(2026, 11, 22, 18)).sky, "cloudyDay"); // noon in Chicago
  assert.equal(plainSky(41.9, -87.6, Date.UTC(2026, 11, 22, 6)).sky, "cloudyNight");
  assert.equal(plainSky(41.9, -87.6, Date.UTC(2026, 5, 21, 1)).sky, "cloudyDay"); // 8 PM in June
});

test("app.js and live.js load the same copy of sky.js", async () => {
  const version = async (f) => (await readFile(new URL(`../../public/${f}`, import.meta.url), "utf8")).match(/sky\.js\?v=(\d+)/)[1];
  assert.equal(await version("app.js"), await version("live.js"));
});
