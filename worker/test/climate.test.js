import { test } from "node:test";
import assert from "node:assert/strict";
import { dayIndex, smooth, buildClimate, bestStretch, countDays, buildRecent, uvEstimate, precipFactors, applyPrecipFactors, wetCutoffs, withWetCutoffs, snowTargets, snowFactors, adjustForElevation } from "../climate.js";
import { ratings, niceScore, band, factorPoints, WEIGHTS, normalizePrefs, isDefaultPrefs, makeScorer } from "../../public/score.js";

test("dayIndex maps dates onto a 365-day year and skips Feb 29", () => {
  assert.equal(dayIndex("2023-01-01"), 0);
  assert.equal(dayIndex("2024-03-01"), 59);
  assert.equal(dayIndex("2024-02-29"), -1);
  assert.equal(dayIndex("2023-12-31"), 364);
});

test("smooth wraps around the end of the year", () => {
  const values = new Array(365).fill(0);
  values[0] = 31;
  const out = smooth(values);
  assert.equal(out[0], 1);
  assert.equal(out[364], 1); // Dec 31 sees Jan 1
  assert.equal(out[200], 0);
});

test("ratings hit 10 in the ideal range and 0 at the extremes", () => {
  assert.equal(ratings.temperature(72), 10);
  assert.equal(ratings.temperature(45), 0);
  assert.equal(ratings.temperature(95), 0);
  assert.equal(ratings.humidity(50), 10);
  assert.equal(ratings.humidity(75), 0);
  assert.equal(ratings.rain(0), 10);
  assert.equal(ratings.rain(60), 0);
  assert.equal(ratings.clouds(20), 10);
  assert.equal(ratings.clouds(100), 3);
  assert.equal(ratings.clouds(0), 8);
  assert.equal(ratings.wind(5), 10);
  assert.equal(ratings.wind(30), 0);
});

test("score matches the step 1 mockup for Seattle in July and January", () => {
  const july = niceScore({ feelsF: 77, lowF: 57, dewF: 52, wetPct: 13, cloudPct: 35, windMph: 7 });
  const jan = niceScore({ feelsF: 48, lowF: 37, dewF: 34, wetPct: 55, cloudPct: 80, windMph: 9 });
  assert.equal(july, 94);
  assert.equal(jan, 39);
  assert.equal(band(july), "Great");
  assert.equal(band(jan), "Poor");
  assert.equal(niceScore({ feelsF: 72, lowF: 60, dewF: 50, wetPct: 0, cloudPct: 20, windMph: 5 }), 100);
});

test("factor points add up to the score and never exceed each weight", () => {
  const input = { feelsF: 77, lowF: 57, dewF: 52, wetPct: 13, cloudPct: 35, windMph: 7 };
  const pts = factorPoints(input);
  const sum = Object.values(pts).reduce((a, b) => a + b, 0);
  assert.equal(Math.round(sum), niceScore(input));
  for (const [k, v] of Object.entries(pts)) assert.ok(v <= WEIGHTS[k] * 10, k);
});

test("the overnight low counts: frosty or muggy nights cost points, a missing low drops out", () => {
  assert.equal(ratings.night(55), 10);
  assert.equal(ratings.night(68), 10);
  assert.equal(ratings.night(45), 5);
  assert.equal(ratings.night(35), 0);
  assert.equal(ratings.night(74), 5);
  assert.equal(ratings.night(80), 0);
  const day = { feelsF: 75, dewF: 50, wetPct: 0, cloudPct: 20, windMph: 5 };
  assert.equal(niceScore({ ...day, lowF: 60 }), 100);
  assert.equal(niceScore({ ...day, lowF: 35 }), 90);
  assert.equal(niceScore({ ...day, lowF: 80 }), 90);
  assert.equal(niceScore({ ...day, lowF: null }), 100);
  assert.equal(WEIGHTS.temperature + WEIGHTS.night, 3.5);
});

test("personal weights saved before the overnight low split their temperature weight 5 to 2", () => {
  const old = { weights: { temperature: 7, humidity: 1, rain: 1, clouds: 0.5, wind: 0.5 } };
  const w = normalizePrefs(old).weights;
  assert.ok(Math.abs(w.temperature / w.night - 2.5) < 1e-9);
  assert.ok(isDefaultPrefs({ weights: { temperature: 3.5, humidity: 1.5, rain: 2.5, clouds: 1.5, wind: 1 } }));
  assert.ok(!isDefaultPrefs({ nightLoF: 50 }));
  const warmNights = makeScorer({ nightLoF: 65, nightHiF: 75 });
  const day = { feelsF: 85, dewF: 50, wetPct: 0, cloudPct: 20, windMph: 5 };
  assert.ok(warmNights.score({ ...day, lowF: 72 }) > niceScore({ ...day, lowF: 72 }));
});

test("bestStretch finds the run of days near the peak, across New Year", () => {
  const scores = new Array(365).fill(20);
  for (let i = 360; i < 365; i++) scores[i] = 90;
  for (let i = 0; i < 4; i++) scores[i] = 92;
  const best = bestStretch(scores);
  assert.equal(best.score, 92);
  assert.equal(best.start, 360);
  assert.equal(best.end, 3);
});

// Ten years of a smooth seasonal cycle: warm, dry summers and cool, wet winters.
function syntheticDaily() {
  const time = [];
  const d = {
    temperature_2m_max: [], temperature_2m_min: [], apparent_temperature_max: [], precipitation_sum: [],
    wind_speed_10m_mean: [], dew_point_2m_mean: [], relative_humidity_2m_mean: [], cloud_cover_mean: [],
  };
  for (let t = Date.UTC(2015, 0, 1); t <= Date.UTC(2024, 11, 31); t += 86400000) {
    const date = new Date(t).toISOString().slice(0, 10);
    const doy = dayIndex(date) < 0 ? 59 : dayIndex(date);
    const summer = -Math.cos((2 * Math.PI * (doy - 15)) / 365); // -1 mid Jan, +1 mid Jul
    time.push(date);
    d.temperature_2m_max.push(15 + 10 * summer);
    d.temperature_2m_min.push(7 + 7 * summer);
    d.apparent_temperature_max.push(15 + 10 * summer);
    d.precipitation_sum.push(summer > 0.5 ? 0 : (doy % 2) * 4); // every other day wet outside summer
    d.wind_speed_10m_mean.push(12);
    d.dew_point_2m_mean.push(6 + 5 * summer);
    d.relative_humidity_2m_mean.push(75);
    d.cloud_cover_mean.push(60 - 30 * summer);
  }
  return { time, ...d };
}

test("buildClimate averages ten years into one smoothed, scored year", () => {
  const c = buildClimate(syntheticDaily());
  assert.equal(c.days.score.length, 365);
  assert.equal(c.months.length, 12);
  assert.ok(c.months[6].hi > 24 && c.months[6].hi < 26, `July high ${c.months[6].hi}`);
  assert.ok(c.months[0].hi > 4 && c.months[0].hi < 7, `January high ${c.months[0].hi}`);
  assert.ok(c.months[6].wet < 10, "July is mostly dry");
  assert.ok(c.months[0].wet > 40, "January is wet about half the time");
  assert.ok(c.months[6].score > c.months[0].score + 30, "summer scores well above winter");
  assert.ok(c.best.peak > 150 && c.best.peak < 240, `best day ${c.best.peak} is in summer`);
  assert.ok(c.year.precip > 0);
  assert.ok(c.days.score.every((s) => s >= 0 && s <= 100));
});

test("countDays splits actual days into bands and averages per year", () => {
  const daily = syntheticDaily();
  const { year, months } = countDays(daily);
  const total = year.great + year.nice + year.fair + year.poor;
  assert.ok(total >= 363 && total <= 367, `about 365 days a year, got ${total}`);
  assert.ok(months[6].great + months[6].nice > 25, "July is mostly nice");
  assert.ok(months[0].poor > months[6].poor, "January has more poor days than July");
});

test("buildRecent lays this year on the calendar and stops where data stops", () => {
  const daily = syntheticDaily();
  const n = daily.time.indexOf("2024-03-31") + 1;
  const start = daily.time.indexOf("2024-01-01");
  const part = {};
  for (const [k, v] of Object.entries(daily)) part[k] = v.slice(start, n);
  part.temperature_2m_max = part.temperature_2m_max.concat([null]); // a trailing empty day is ignored
  const r = buildRecent(part, 47.5, 50);
  assert.equal(r.through, "2024-03-31");
  assert.equal(r.days.score.length, 89 + 1);
  assert.equal(r.precip[3], null, "no April yet");
  assert.ok(r.precip[0] > 0);
  const c = r.counts;
  assert.equal(c.great + c.nice + c.fair + c.poor, 90);
});

test("uvEstimate is high on clear summer days and low in winter and under clouds", () => {
  assert.ok(uvEstimate(180, 30, 0, 30) > 9, "clear summer noon in the South");
  assert.ok(uvEstimate(350, 47.6, 0, 5) < 2, "Seattle in December");
  assert.ok(uvEstimate(180, 40, 0, 8) < uvEstimate(180, 40, 0, 28), "clouds cut UV");
  assert.equal(uvEstimate(180, 40, 0, null), null);
});

test("sampleInputs keeps 52 weekly samples of each score input, in °F, %, and mph", async () => {
  const { sampleInputs } = await import("../board.js");
  const c = buildClimate(syntheticDaily());
  const s = sampleInputs(c.days);
  assert.equal(s.length, 5);
  assert.ok(s.every((a) => a.length === 52 && a.every(Number.isInteger)));
  assert.ok(s[0][28] > s[0][2], "feels-like is warmer in July than January");
});

test("precipFactors brings each month's average to the normal, and leans on the yearly ratio in dry months", () => {
  const time = [];
  const precipitation_sum = [];
  const snowfall_sum = [];
  for (const year of [2023, 2025]) {
    for (let t = Date.UTC(year, 0, 1); t < Date.UTC(year + 1, 0, 1); t += 86400000) {
      const date = new Date(t).toISOString().slice(0, 10);
      time.push(date);
      const month = Number(date.slice(5, 7));
      precipitation_sum.push(month === 7 ? 0.01 : 2); // July is nearly dry in the model
      snowfall_sum.push(month === 1 ? 1 : 0);
    }
  }
  const daily = { time, precipitation_sum, snowfall_sum };
  const normals = [31, 28, 31, 30, 31, 30, 50, 31, 30, 31, 30, 31]; // 1 mm a day, but 50 mm in July
  const f = precipFactors(daily, normals);
  assert.equal(f[0], 0.5);
  assert.equal(f[3], 0.5);
  const yearly = normals.reduce((a, b) => a + b) / (2 * 365 - 31 * 2 + 0.31);
  assert.ok(Math.abs(f[6] - yearly) < 0.01, "July uses the yearly ratio, not 50 / 0.31");
  const scaled = applyPrecipFactors(daily, f);
  assert.equal(scaled.precipitation_sum[0], 1);
  assert.equal(scaled.snowfall_sum[0], 0.5, "snow scales with rain");
  assert.equal(daily.precipitation_sum[0], 2, "the input is left alone");
  assert.equal(precipFactors(daily, null), null);
  assert.equal(applyPrecipFactors(daily, null), daily);
});

test("wetCutoffs raise ERA5's drizzle cutoff until wet days match the gauges", () => {
  const time = [];
  const precipitation_sum = [];
  for (const year of [2023, 2025]) {
    for (let t = Date.UTC(year, 0, 1); t < Date.UTC(year + 1, 0, 1); t += 86400000) {
      const date = new Date(t).toISOString().slice(0, 10);
      const day = Number(date.slice(8, 10));
      time.push(date);
      precipitation_sum.push(day <= 20 ? day * 0.5 : 0); // 20 days a month at 0.5 to 10 mm
    }
  }
  const daily = { time, precipitation_sum };
  const plain = buildClimate(daily).months[0].wet; // days 2-20 reach 1 mm: 19 of 31
  assert.equal(plain, Math.round((19 / 31) * 100));
  const cutoffs = wetCutoffs(daily, new Array(12).fill(10)); // gauges: 10 wet days a month
  assert.equal(cutoffs[0], 5.5, "the 10th wettest day of each January has 5.5 mm");
  const fixed = buildClimate(withWetCutoffs(daily, cutoffs));
  assert.equal(fixed.months[0].wet, Math.round((10 / 31) * 100));
  assert.equal(fixed.months[0].precip, buildClimate(daily).months[0].precip, "amounts are untouched");
  assert.equal(wetCutoffs(daily, null), null);
  assert.equal(wetCutoffs(daily, new Array(12).fill(0))[0], 10, "no wet days: cutoff above the wettest day, capped at 10 mm");
});

test("snow: station normals near the zip's height, else Open-Meteo's snow at 10:1", () => {
  const stations = [
    [47.0, -122.0, 100, new Array(12).fill(10)], // close, same height
    [47.01, -122.0, 900, new Array(12).fill(99)], // close, but 800 m higher: skipped
    [48.0, -122.0, 100, new Array(12).fill(50)], // 111 km away: skipped
  ];
  assert.deepEqual(snowTargets(stations, 47.0, -122.0, 120), new Array(12).fill(10));
  assert.equal(snowTargets(stations, 47.0, -122.0, null), null);
  assert.equal(snowTargets(stations, 40, -100, 100), null);

  const time = [];
  const snowfall_sum = [];
  for (let t = Date.UTC(2023, 0, 1); t < Date.UTC(2024, 0, 1); t += 86400000) {
    const date = new Date(t).toISOString().slice(0, 10);
    time.push(date);
    snowfall_sum.push(date.slice(5, 7) === "01" ? 1 : 0); // 31 cm in January only
  }
  const daily = { time, snowfall_sum };
  const f = snowFactors(daily, new Array(12).fill(62), null);
  assert.equal(f[0], 2, "January: 62 cm at the stations vs 31 in ERA5");
  assert.equal(f[6], 1.429, "July: no ERA5 snow to scale, so the plain 10:1 ratio");
  assert.equal(snowFactors(daily, null, new Array(12).fill(0.5))[0], 0.714, "rain factor x 10/7");
  assert.equal(applyPrecipFactors(daily, null, f).snowfall_sum[0], 2);
});

test("adjustForElevation cools a zip above its grid point by the lapse rate", () => {
  const daily = { time: ["2023-01-01"], temperature_2m_max: [10], temperature_2m_min: [0], apparent_temperature_max: [8], dew_point_2m_mean: [-2] };
  const up = adjustForElevation(daily, 100, 600);
  assert.equal(up.temperature_2m_max[0], 6.75);
  assert.equal(up.temperature_2m_min[0], -3.25);
  assert.equal(up.dew_point_2m_mean[0], -3);
  assert.equal(adjustForElevation(daily, 100, null), daily);
});
