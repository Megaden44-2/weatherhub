// The big cities' scores with the current formula, bundled as public/data/city-scores.json
// (scripts/city-scores.mjs). After the formula changes, the cron needs a day or so to rebuild every
// city's stored year (worker/board.js seedNext). Until a city's turn comes, pages take its scores from
// here, so old and new scores are never ranked against each other.

import { DATA_VERSION, SCORE_VERSION } from "./climate.js";

const CURRENT = `${SCORE_VERSION}.${DATA_VERSION}`;
const asset = async (env, path) => {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local${path}`));
  return res.ok ? res.json() : null;
};

// { zip: { avg, nice, great, poor, best, months } }: day counts a year and 12 monthly scores, or {}
// when the file is from another formula.
export async function currentScores(env) {
  const file = await asset(env, "/data/city-scores.json").catch(() => null);
  return file?.version === CURRENT ? file.cities : {};
}

// A leaderboard row (worker/pages.js loadedCities) with current scores, or null when there are none.
export function currentRow(row, scores) {
  if (row.version === CURRENT) return row;
  const s = scores[row.zip];
  if (!s) return null;
  const summary = row.summary && {
    ...row.summary, best: s.best, m: row.summary.m.map((m, i) => m.map((v, k) => (k === 6 ? s.months[i] : v))),
  };
  return { ...row, avg: s.avg, nice: s.nice, great: s.great, poor: s.poor, summary };
}

// A stored year from an older formula with current scores, or null when there are none.
export function currentCell(cell, s) {
  if (!s) return null;
  return {
    ...cell, avg: s.avg, best: s.best, months: cell.months.map((m, i) => ({ ...m, score: s.months[i] })),
    counts: { year: { nice: s.nice - s.great, great: s.great, poor: s.poor } },
  };
}

// The year-round score of a stored year.
export const yearScore = (cell) =>
  cell.avg ?? Math.round(cell.days.score.reduce((a, b) => a + b, 0) / cell.days.score.length);
