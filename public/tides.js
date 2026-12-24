// Tides for places near the coast: the next highs and lows, drawn as the water rising and falling, on the Live view,
// and each day's highs and lows on the Forecast view. t is /api/now's `tides`, or missing away from the coast:
//   { station: { id, name, km }, times: [{ time: "2026-12-24T03:12" (local), m: 3.2 (above the low tide mark), high: true }],
//     curve: { from: "2026-12-23T00:00", step: 30 (minutes), m: [...] } or null: NOAA's own curve, which not every station has }
import { timeText } from "./live.js?v=14";

const HOUR = 3600000;
const ms = (iso) => Date.parse(`${iso}:00Z`); // local times, compared with each other only
const height = (m, us) => (us ? `${(m * 3.28084).toFixed(1).replace(/^-0\.0$/, "0.0")} ft` : `${m.toFixed(1).replace(/^-0\.0$/, "0.0")} m`);

// The water's height at a time: from NOAA's curve, or between the high and low on either side, a cosine as mariners draw
// it (within about a foot of the curve at worst). null outside them.
export function tideAt({ times, curve }, at) {
  const c = curve ? (at - ms(curve.from)) / (curve.step * 60000) : -1, j = Math.floor(c);
  if (j >= 0 && curve.m[j + 1] != null) return curve.m[j] + (curve.m[j + 1] - curve.m[j]) * (c - j);
  const i = times.findIndex((x) => ms(x.time) > at);
  if (i < 1) return null;
  const a = times[i - 1], b = times[i], k = (at - ms(a.time)) / (ms(b.time) - ms(a.time));
  return a.m + ((b.m - a.m) * (1 - Math.cos(k * Math.PI))) / 2;
}

const away = (n) => { const m = Math.round(n / 60000), h = Math.floor(m / 60); return h ? `${h}h ${m % 60}m` : `${m}m`; };

// The Live view's card, or "" away from the coast. time: now, local.
export function tideCard(t, { time, us, esc }) {
  const now = ms(time), times = t?.times || [];
  const next = times.findIndex((x) => ms(x.time) > now);
  if (next < 1 || tideAt(t, now) == null) return "";
  const from = now - 2 * HOUR, to = now + 24 * HOUR;
  const W = 1000, PH = 160, top = 46, bottom = 108;
  const X = (at) => ((at - from) / (to - from)) * W;
  const curve = [];
  for (let at = from; at <= to; at += HOUR / 6) { const m = tideAt(t, at); if (m != null) curve.push([at, m]); }
  const all = curve.map((p) => p[1]), lo = Math.min(...all), hi = Math.max(...all);
  const Y = (m) => bottom - ((m - lo) / (hi - lo || 1)) * (bottom - top);
  const line = curve.map(([at, m], i) => `${i ? "L" : "M"}${X(at).toFixed(1)} ${Y(m).toFixed(1)}`).join("");
  const x0 = X(curve[0][0]), x1 = X(curve.at(-1)[0]), here = Y(tideAt(t, now));
  const n = times[next], rising = n.high, m = tideAt(t, now);
  const marks = times.filter((x) => ms(x.time) > now + HOUR * 0.5 && X(ms(x.time)) < W * 0.965);
  const pct = (v) => `${((v / W) * 100).toFixed(2)}%`;
  return `<section class="card live-tide" aria-labelledby="tideTitle">
    <h2 class="label" id="tideTitle"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9q3-3 6 0t6 0 6 0M3 15q3-3 6 0t6 0 6 0"/></svg>Tides</h2>
    <div class="tide-top"><p><b>${rising ? "Rising" : "Falling"}</b><span>${height(m, us)} now</span></p>
      <p><b>${timeText(n.time)}</b><span>${n.high ? "High" : "Low"} tide, in ${away(ms(n.time) - now)}</span></p></div>
    <div class="tide-plot"><svg class="g" viewBox="0 0 ${W} ${PH}" preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id="tideFill" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#5fc4ff" stop-opacity="0.75"/><stop offset="1" stop-color="#1f6fd0" stop-opacity="0.35"/></linearGradient></defs>
        <path d="${line}L${x1} ${PH}L${x0} ${PH}z" fill="url(#tideFill)"/><path d="${line}" fill="none" stroke="#a5deff" stroke-width="3" vector-effect="non-scaling-stroke"/></svg>
      <i class="tide-now" style="left:${pct(X(now))};top:${here.toFixed(1)}px"></i>
      <ol aria-label="Next high and low tides">${marks.map((x) => `<li class="${x.high ? "hi" : "lo"}" style="left:clamp(38px, ${pct(X(ms(x.time)))}, calc(100% - 38px));top:${Y(x.m).toFixed(1)}px"><b>${timeText(x.time)}</b><span>${x.high ? "High" : "Low"} ${height(x.m, us)}</span></li>`).join("")}</ol></div>
    <p class="note">Predicted at ${esc(t.station.name)}, ${us ? `${Math.max(1, Math.round(t.station.km / 1.609))} mi` : `${Math.max(1, Math.round(t.station.km))} km`} away. Heights are above the average low tide. Not for navigation.</p></section>`;
}

// One date's highs and lows for the Forecast view, as [name, value] facts. [] away from the coast.
export function tideFacts(t, date, us) {
  const on = (t?.times || []).filter((x) => x.time.startsWith(date));
  const row = (high) => on.filter((x) => x.high === high).map((x) => `${timeText(x.time)} <small>${height(x.m, us)}</small>`).join("<br>");
  return [["High tide", row(true)], ["Low tide", row(false)]].filter(([, v]) => v);
}
