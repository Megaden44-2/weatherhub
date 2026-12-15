// "Best time to visit" wording, shared by the city pages (worker/pages.js) and the app (app.js),
// so both say the same thing about a place. Input is the API's metric `months` and `best`.

// No imports, so the Worker bundle and the browser (which loads score.js with a ?v= cache key)
// can both load this file as is. band() matches score.js.
const cToF = (c) => (c * 9) / 5 + 32;
const kmhToMph = (k) => k / 1.609344;
export const band = (s) => (s >= 80 ? "Great" : s >= 60 ? "Nice" : s >= 40 ? "Fair" : "Poor");

export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTH_START = MONTH_DAYS.reduce((acc, d, i) => (acc.push(i ? acc[i - 1] + MONTH_DAYS[i - 1] : 0), acc), []);

// City guide URL: ("St. Paul", "MN") -> "/weather/mn/st-paul". Used by worker/pages.js too.
export const slug = (name) => name.toLowerCase().replace(/['.]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export const cityPath = (city, state) => `/weather/${state.toLowerCase()}/${slug(city)}`;

// Census names stored for a city before cities.json was cleaned up -> the name people use.
// Leaderboard rows keep the name they were saved with, so pages and the Top 10 pass names through this.
const OLD_NAMES = {
  "Urban Honolulu": "Honolulu", "Augusta-Richmond County": "Augusta", "Athens-Clarke County": "Athens",
  "Macon-Bibb County": "Macon", "Lexington-Fayette urban county": "Lexington", "Boise City": "Boise",
  "San Buenaventura (Ventura)": "Ventura",
};
export const cityName = (name) => OLD_NAMES[name] || String(name).split("/")[0];
// Guide slugs of those old names -> the new slug, for redirects ("urban-honolulu" -> "honolulu").
export const OLD_SLUGS = Object.fromEntries(Object.entries(OLD_NAMES).map(([a, b]) => [slug(a), slug(b)]));

function monthOf(i) {
  let m = 11;
  while (MONTH_START[m] > i) m--;
  return m;
}

// Day 0..364 -> "early May", "mid May" or "late May".
export function partOfMonth(i) {
  let m = 11;
  while (MONTH_START[m] > i) m--;
  const d = i - MONTH_START[m] + 1;
  return `${d <= 10 ? "early" : d <= 20 ? "mid" : "late"} ${MONTHS[m]}`;
}

// The best stretch of the year in words: "late April to early June" or "around mid May".
export function stretchText(best) {
  if (best.start === best.end) return `around ${partOfMonth(best.peak)}`;
  const a = partOfMonth(best.start);
  const b = partOfMonth(best.end);
  return a === b ? `around ${a}` : `${a} to ${b}`;
}

// Months to recommend and to skip. Best: the top months within 5 points of the nicest (1 to 3).
// Avoid: up to 2 of the lowest months, only when they're clearly worse (under 60 and 15+ below the best).
export function bestMonths(months) {
  const ranked = months.map((m, i) => ({ i, score: m.score })).sort((a, b) => b.score - a.score);
  const top = ranked[0].score;
  const best = ranked.filter((r) => r.score >= top - 5).slice(0, 3).map((r) => r.i);
  const avoid = ranked.slice().reverse().filter((r) => r.score < 60 && r.score <= top - 15).slice(0, 2).map((r) => r.i);
  return { best, avoid, ranked: ranked.map((r) => r.i) };
}

// Calendar-order list of month names: "April, May and June".
export function listMonths(idx) {
  const names = idx.slice().sort((a, b) => a - b).map((i) => MONTHS[i]);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0] || "";
}

export function tempWord(hiF) {
  if (hiF < 32) return "frigid";
  if (hiF < 45) return "cold";
  if (hiF < 58) return "cool";
  if (hiF < 68) return "mild";
  if (hiF <= 82) return "warm";
  if (hiF < 92) return "hot";
  return "very hot";
}

// A few words on what a month feels like: "warm, dry and sunny", "hot and muggy".
export function monthFeel(m) {
  const words = [tempWord(cToF(m.hi))];
  const dewF = cToF(m.dew);
  if (dewF >= 68) words.push("muggy");
  else if (dewF >= 60) words.push("humid");
  if ((m.snowDays || 0) >= 3) words.push("snowy");
  else if (m.wet >= 40) words.push("often wet");
  else if (m.wet <= 15) words.push("dry");
  if (m.cloud >= 65) words.push("gray");
  else if (m.cloud <= 35) words.push("sunny");
  if (kmhToMph(m.wind) >= 14) words.push("windy");
  return words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}` : words[0];
}

// One-paragraph answer to "when is the best time to visit?".
export function visitSummary(name, months, bestDays) {
  const { best, avoid, ranked } = bestMonths(months);
  const top = months[best[0]];
  let text = `The best time to visit ${name} is ${stretchText(bestDays)}, when the weather is at its nicest. ` +
    `${MONTHS[best[0]]} rates highest, with a nice weather score of ${top.score} (${band(top.score)}): ${monthFeel(top)}, ` +
    `with highs around ${Math.round(cToF(top.hi))}°F.`;
  // Best months outside the best stretch (a second season, like fall after spring).
  const inStretch = new Set();
  for (let d = bestDays.start, k = 0; k < 365; d = (d + 1) % 365, k++) {
    inStretch.add(monthOf(d));
    if (d === bestDays.end) break;
  }
  const also = best.filter((i) => !inStretch.has(i));
  if (also.length) text += ` ${listMonths(also)} ${also.length > 1 ? "are" : "is"} nearly as nice.`;
  if (avoid.length) {
    const w = months[avoid[0]];
    text += ` ${listMonths(avoid)} ${avoid.length > 1 ? "are" : "is"} the least pleasant` +
      ` (${MONTHS[avoid[0]]} is ${monthFeel(w)}, score ${w.score}).`;
  } else {
    const low = ranked[11];
    text += ` There's no bad month: even the lowest-rated, ${MONTHS[low]}, scores ${months[low].score}.`;
  }
  return text;
}
