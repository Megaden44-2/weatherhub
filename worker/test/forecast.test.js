// The Forecast view's own arithmetic (public/forecast.js).
import assert from "node:assert/strict";
import test from "node:test";

const { amountOn, bestDay, hoursOn, renderForecast } = await import("../../public/forecast.js");

test("the best day is the highest score, the sooner of two equals", () => {
  assert.equal(bestDay([40, 72, null, 72]), 1);
  assert.equal(bestDay([null, null]), -1);
});

test("a day's hours are its own, and missing columns are empty rather than wrong", () => {
  const week = { time: ["2026-12-24T23:00", "2026-12-25T00:00", "2026-12-25T01:00"], temp: [1, 2, 3], gust: [9, null, 8] };
  const h = hoursOn(week, "2026-12-25");
  assert.deepEqual([h.time.length, h.temp, h.gust, h.pop], [2, [2, 3], [null, 8], [null, null]]);
  assert.deepEqual(hoursOn(undefined, "2026-12-25").time, [], "an answer from before there were hours");
});

test("an amount is named only when the forecast gives one", () => {
  const D = { snow: [0, 2, 0], precip: [0, 3, 4] };
  assert.deepEqual([0, 1, 2].map((i) => amountOn(D, i)), [null, { snow: 2 }, { rain: 4 }]);
});

test("a place with no forecast says so", () => {
  const el = {};
  renderForecast(el, { days: { date: [] } }, { fmt: {}, days: {}, esc: String, dayIndexOf: () => 0 });
  assert.match(el.innerHTML, /no forecast for this place/);
});
