import { test } from "node:test";
import assert from "node:assert/strict";
import { dayIndex, smooth, buildClimate, bestStretch, countDays, buildRecent, uvEstimate, fillRain, precipFactors, applyPrecipFactors, wetCutoffs, withWetCutoffs, snowTargets, snowFactors, adjustForElevation } from "../climate.js";
import { niceScore, band, canScore, cToF, factors, forecastInputs, pointsLost, yearBand, yearPercentile } from "../../public/score.js";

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

// Fifteen example days and the word a person gave each one (Dec 2026), which the formula was tuned to.
const day = (hiF, over = {}) => ({ hiF, lowF: Math.max(50, Math.min(68, hiF - 20)), dewF: 45, rainPct: 0, rainMm: 0, cloudPct: 20, windMph: 6, ...over });
const RATED = [
  ["sunny 60", day(60), "Great"],
  ["sunny 50", day(50), "Fair"],
  ["sunny 40", day(40), "Poor"],
  ["gray 60", day(60, { cloudPct: 100 }), "Nice"],
  ["dry 88", day(88), "Fair"],
  ["dry 97", day(97), "Poor"],
  ["muggy 84", day(84, { dewF: 69 }), "Fair"],
  ["very muggy 92", day(92, { dewF: 75 }), "Poor"],
  ["half cloudy 75", day(75, { cloudPct: 50 }), "Great"],
  ["overcast 75", day(75, { cloudPct: 100 }), "Nice"],
  ["a brief shower, 74", day(74, { rainPct: 100, rainMm: 1.5, cloudPct: 50 }), "Nice"],
  ["rain most of the day, 74", day(74, { rainPct: 100, rainMm: 15, cloudPct: 95 }), "Poor"],
  ["windy 72", day(72, { windMph: 20 }), "Fair"],
  ["85 with a sticky night", day(85, { lowF: 76, dewF: 68 }), "Fair"],
];

test("the score agrees with how a person rated example days", () => {
  for (const [name, x, word] of RATED) assert.equal(band(niceScore(x)), word, `${name}: ${niceScore(x)}`);
  assert.equal(niceScore(day(72)), 100);
});

test("one awful factor sinks a day, and mild ones only nudge it", () => {
  assert.ok(niceScore(day(108)) < 10, "clear and 108");
  assert.ok(niceScore(day(30)) < 15, "clear and 30");
  assert.equal(niceScore(day(75, { lowF: 38 })), 94, "a cold night counts a little");
  assert.equal(niceScore(day(75, { lowF: null })), 100, "a missing low costs nothing");
  assert.equal(factors(day(60, { dewF: 58 })).humidity, 1, "humidity doesn't matter while it's cool");
  assert.ok(niceScore(day(75, { rainPct: 30, rainMm: 5 })) > niceScore(day(75, { rainPct: 90, rainMm: 5 })), "a chance of rain costs less than rain");
});

test("points lost add up to what's missing from 100", () => {
  for (const [name, x] of RATED) {
    const lost = pointsLost(x);
    const sum = Object.values(lost).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(100 - sum - niceScore(x)) <= 0.5 + 1e-9, name);
    assert.ok(Object.values(lost).every((v) => v >= 0), name);
  }
  assert.ok(Object.values(pointsLost(day(72))).every((v) => v === 0));
  const wet = pointsLost(day(74, { rainPct: 100, rainMm: 15, cloudPct: 80 }));
  assert.ok(wet.rain > wet.clouds && wet.temperature === 0);
});

test("a forecast's rain amount is read as the amount if it rains", () => {
  const d = { hi: [24], lo: [15], dew: [8], pop: [50], precip: [3], cloud: [20], wind: [8] };
  const x = forecastInputs(d, 0);
  assert.equal(x.rainPct, 50);
  assert.equal(x.rainMm, 6);
  assert.equal(x.hiF, cToF(24));
  assert.ok(canScore(d, 0));
  assert.ok(!canScore({ ...d, dew: [null] }, 0));
});

test("a year is compared with the rest of the country", () => {
  assert.equal(yearPercentile(20), 1);
  assert.equal(yearPercentile(100), 99);
  assert.ok(yearPercentile(50) > 45 && yearPercentile(50) < 60);
  assert.ok(yearPercentile(84) > yearPercentile(59));
  assert.equal(yearBand(84), "Great");
  assert.equal(yearBand(44), "Poor");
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
  // The points taken away from a typical day add up to the rest of its 100.
  for (const i of [0, 100, 200, 300]) {
    const lost = Object.values(c.days.lost).reduce((a, v) => a + v[i], 0);
    assert.ok(Math.abs(100 - lost - c.days.score[i]) < 1.5, `day ${i}: ${lost} lost, score ${c.days.score[i]}`);
  }
  // The usual range for each week: 21 rising scores.
  assert.equal(c.scoreRange.length, 52);
  for (const r of c.scoreRange) {
    assert.equal(r.length, 21);
    assert.ok(r.every((v, i) => i === 0 || v >= r[i - 1]));
  }
  assert.ok(c.scoreRange[28][10] > c.scoreRange[2][10] + 30, "July days run well above January's");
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

test("a zip with no rain gauge gets days that match its normals, and without normals still gets a score", () => {
  const daily = { ...syntheticDaily() };
  assert.equal(fillRain(daily, [], []), daily, "real rain records are left alone");
  daily.precipitation_sum = daily.time.map(() => null);
  const c = buildClimate(fillRain(daily, new Array(12).fill(60), new Array(12).fill(6)));
  assert.ok(c.months.every((m) => m.wet > 15 && m.wet < 25), `wet days ${c.months.map((m) => m.wet)}`);
  assert.ok(Math.abs(c.year.precip - 720) < 30, `rain ${c.year.precip}`);
  assert.ok(c.months[6].score > 60);
  assert.ok(buildClimate(fillRain(daily, null, null)).months[6].score > 60);
});
