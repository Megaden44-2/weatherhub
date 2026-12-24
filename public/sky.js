// The live sky: a canvas that draws current conditions. One look per kind of weather, lit for the time of
// day, moved by the real wind. Used by the Live view (public/app.js).
const TAU = Math.PI * 2;
const lerp = (a, b, k) => a + (b - a) * k;
const rnd = (i) => { const x = Math.sin(i * 127.1 + 11.7) * 43758.5453; return x - Math.floor(x); };
const mod = (a, n) => ((a % n) + n) % n;

// Top, middle and bottom of the sky. All dark enough for white text.
const SKY = {
  calmDay: ["#1d4575", "#2c5f97", "#3b73ac"], calmNight: ["#0c1430", "#16234a", "#223462"],
  day: ["#1557a5", "#2a74c0", "#3579bd"], cloudyDay: ["#41556b", "#566b82", "#66798d"], rainDay: ["#2c3a4a", "#3d5064", "#4d6175"],
  dusk: ["#27306b", "#7a4684", "#bf5d45"], cloudyDusk: ["#33384f", "#5c526a", "#8a665f"],
  night: ["#070d26", "#121f49", "#22356b"], cloudyNight: ["#10151f", "#1c2531", "#293442"],
  storm: ["#161c29", "#273244", "#3a475b"], snow: ["#465a72", "#586d85", "#63778f"], snowNight: ["#1a2435", "#2b3950", "#3c4d66"],
  fog: ["#4d5a66", "#5d6a75", "#65717b"], fogNight: ["#1f262e", "#2f3841", "#3d4750"],
};

// What to draw for a place's live weather (/api/now). kind: weather(code).kind from live.js.
export function describe(live, kind) {
  const min = (iso) => Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16));
  const now = min(live.time), up = min(live.days.sunrise[0]), down = min(live.days.sunset[0]);
  const dusk = Math.min(Math.abs(now - up), Math.abs(now - down)) < 40;
  const c = live.current;
  const isDay = Boolean(c.isDay);
  // "Cloudy" starts at 5/8 cover, but a sun beside that word looks wrong: draw a full deck.
  const cloud = ["rain", "storm", "snow"].includes(kind) ? 100 : kind === "cloud" ? Math.max(c.cloud ?? 0, 80) : c.cloud ?? 0;
  const gray = cloud >= 80;
  const light = dusk ? "Dusk" : isDay ? "Day" : "Night";
  let sky = gray ? `cloudy${light}` : light.toLowerCase();
  if (kind === "rain") sky = isDay ? "rainDay" : "cloudyNight";
  if (kind === "storm") sky = "storm";
  if (kind === "snow") sky = isDay ? "snow" : "snowNight";
  if (kind === "fog") sky = isDay ? "fog" : "fogNight";
  return {
    kind, sky, isDay, dusk, cloud, wind: c.wind ?? 0,
    // Blowing toward the right when the wind comes from the west half of the compass.
    blow: Math.sin(((c.dir ?? 270) * Math.PI) / 180) <= 0 ? 1 : -1,
    sun: isDay ? Math.max(0, Math.min(1, (now - up) / (down - up || 1))) : null, moon: moonPhase(live.time), heavy: [65, 75, 82, 95, 96, 99].includes(c.code) ? 1 : [61, 51, 71, 80].includes(c.code) ? 0.45 : 0.7,
  };
}
// The calm sky behind the typical year, and behind Live until its weather loads: plain and still, for day or
// night at this place.
export function plainSky(lat, lon, at = Date.now()) {
  const day = (at - Date.UTC(2000, 0, 1, 12)) / 864e5;
  const tilt = -0.4093 * Math.cos(((day + 11.5) / 365.25) * TAU); // the sun's latitude, close enough here
  const angle = (((at / 36e5) % 24) - 12 + lon / 15) * (TAU / 24);
  const la = (lat * TAU) / 360;
  const up = Math.sin(la) * Math.sin(tilt) + Math.cos(la) * Math.cos(tilt) * Math.cos(angle) > 0;
  return { kind: "plain", sky: up ? "calmDay" : "calmNight" };
}
export const skyColors = (scene) => SKY[scene.sky];
// The moon's phase: 0 new, 0.5 full.
export function moonPhase(iso) {
  const days = (Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10), 12) - Date.UTC(2000, 0, 6, 18, 14)) / 864e5;
  return mod(days / 29.530588853, 1);
}
export function moonPath(cx, cy, r, phase) {
  // The lit part: a half circle on the lit side, closed by an ellipse for the shadow's edge.
  const k = Math.cos(phase * TAU), wax = phase < 0.5 ? 1 : 0;
  return `M${cx} ${cy - r}A${r} ${r} 0 0 ${wax} ${cx} ${cy + r}A${Math.abs(k) * r} ${r} 0 0 ${(k > 0) === (wax === 1) ? 0 : 1} ${cx} ${cy - r}Z`;
}

// Soft clouds, painted once and then only moved.
const puffs = {};
function puff(seed, color) {
  const key = seed + color;
  if (puffs[key]) return puffs[key];
  const c = document.createElement("canvas");
  c.width = 520; c.height = 230;
  const g = c.getContext("2d");
  const blob = (x, y, r, a) => {
    const s = g.createRadialGradient(x, y, 0, x, y, r);
    s.addColorStop(0, `rgba(${color},${a})`); s.addColorStop(0.55, `rgba(${color},${a * 0.55})`); s.addColorStop(1, `rgba(${color},0)`);
    g.fillStyle = s; g.fillRect(x - r, y - r, r * 2, r * 2);
  };
  for (let i = 0; i < 34; i++) {
    const u = rnd(seed * 50 + i), x = 70 + u * 380, dome = Math.sin(((x - 40) / 440) * Math.PI);
    blob(x, 160 - rnd(seed * 70 + i) * 95 * dome, 26 + 44 * dome * (0.5 + rnd(seed * 90 + i) * 0.6), 0.34);
  }
  return (puffs[key] = c);
}

const FADE = 0.7; // seconds to blend from one scene to the next

export class Sky {
  // spot(): where the sun or moon hangs, [x, y] in the window, so it can keep clear of the words.
  // onSlow(): called once when the device can't keep up, for the page to drop its costly effects.
  constructor(canvas, { spot, onSlow } = {}) {
    this.c = canvas; this.g = canvas.getContext("2d"); this.spot = spot; this.onSlow = onSlow;
    this.on = false; this.slow = 0;
    this.still = matchMedia("(prefers-reduced-motion: reduce)");
    new ResizeObserver(() => { if (this.on) { this.size(); this.paint(this.clock()); } }).observe(canvas);
    // A phone can drop the canvas while the page is in the background; a still sky has to be painted again.
    canvas.addEventListener("contextrestored", () => { if (this.on) this.paint(this.clock()); });
    this.step = (ms) => this.frame(ms);
  }
  clock() { return performance.now() / 1000 + 4; }
  size() {
    const r = Math.min(devicePixelRatio || 1, 1.5);
    this.w = this.c.clientWidth; this.h = this.c.clientHeight;
    this.c.width = Math.max(1, Math.round(this.w * r)); this.c.height = Math.max(1, Math.round(this.h * r));
  }
  // The same scene again only moves on; a different one fades in over the last frame.
  show(scene) {
    const same = this.on && JSON.stringify(scene) === JSON.stringify(this.s);
    if (same) return;
    if (this.on && !this.still.matches && this.w) {
      const old = document.createElement("canvas");
      old.width = this.c.width; old.height = this.c.height;
      old.getContext("2d").drawImage(this.c, 0, 0);
      this.old = old; this.fadeFrom = this.clock();
    }
    this.s = scene;
    if (!this.on) { this.on = true; this.size(); }
    if (!this.moving) { this.moving = true; this.last = this.prev = 0; this.lags = []; requestAnimationFrame(this.step); }
    this.paint(this.clock());
  }
  // About 30 frames a second. A slow device first loses the frosted cards, then the motion.
  frame(ms) {
    if (this.still.matches || this.slow > 1) this.old = null;
    if (this.still.matches || this.slow > 1 || (this.s.kind === "plain" && !this.old)) { this.moving = false; return this.paint(this.clock()); }
    requestAnimationFrame(this.step);
    if (document.hidden) { this.prev = 0; return; }
    if (this.prev && ms - this.prev < 500) this.lags.push(ms - this.prev);
    this.prev = ms;
    if (this.lags.length === 90) {
      const typical = this.lags.sort((a, b) => a - b)[45];
      this.lags = [];
      if (typical > 40) { this.slow++; if (this.slow === 1) this.onSlow?.(); }
    }
    if (ms - this.last < 32) return;
    this.last = ms;
    this.paint(this.clock());
  }
  paint(t) {
    this.draw(t);
    if (!this.old) return;
    const k = (this.clock() - this.fadeFrom) / FADE;
    if (k >= 1) { this.old = null; return; }
    this.g.globalAlpha = 1 - k; this.g.drawImage(this.old, 0, 0, this.w, this.h); this.g.globalAlpha = 1;
  }
  draw(t) {
    const { g, w, h, s } = this;
    if (!s || !w || !h) return;
    // Set every time: a canvas that iOS dropped and gave back has forgotten its scale, and would draw small.
    g.setTransform(this.c.width / w, 0, 0, this.c.height / h, 0, 0); g.globalAlpha = 1;
    const sky = g.createLinearGradient(0, 0, 0, h);
    SKY[s.sky].forEach((c, i) => sky.addColorStop(i / 2, c));
    g.fillStyle = sky; g.fillRect(0, 0, w, h);
    if (s.kind === "plain") return;
    const gray = s.cloud >= 80;
    if (!s.isDay && !gray && s.kind !== "fog") this.stars(t);
    if (!gray && s.kind !== "fog") s.isDay ? this.sun(t) : this.moon(t);
    this.clouds(t);
    if (s.kind === "storm") this.lightning(t);
    if (s.kind === "rain" || s.kind === "storm") this.rain(t);
    if (s.kind === "snow") this.snow(t);
    if (s.kind === "fog") this.fog(t);
    if (s.isDay && !s.dusk && (gray || s.kind === "fog")) this.shade(); // sun() has done it on brighter days
  }
  // Bright clouds and sunshine drift behind the place's name: darken that corner so the words stay readable.
  shade() {
    const { g, w } = this, r = w < 700 ? w * 0.62 : Math.min(w * 0.45, 720), y = 170;
    g.save(); g.translate(w * 0.34, y); g.scale(1, 260 / r);
    const q = g.createRadialGradient(0, 0, r * 0.35, 0, 0, r);
    q.addColorStop(0, "rgba(8,26,52,0.34)"); q.addColorStop(1, "rgba(8,26,52,0)");
    g.fillStyle = q; g.fillRect(-r, -r, r * 2, r * 2); g.restore();
  }
  sun(t) {
    const { g, w, h, s } = this;
    let [x, y] = this.spot?.() ?? [w * 0.7, 124];
    // Near sunrise and sunset it sits low, on the side it really is.
    if (s.dusk) { y = h * 0.62; x = w * (s.sun < 0.5 ? 0.14 : 0.86); }
    const big = Math.min(Math.max(w, h) * 0.7, 900), pulse = 1 + Math.sin(t * 0.5) * 0.03;
    const glow = (r, stops) => {
      const q = g.createRadialGradient(x, y, 0, x, y, r);
      stops.forEach(([k, c]) => q.addColorStop(k, c)); g.fillStyle = q; g.fillRect(x - r, y - r, r * 2, r * 2);
    };
    const tint = s.dusk ? "255,190,110" : "255,240,190";
    glow(big * pulse, [[0, `rgba(${tint},0.5)`], [0.25, `rgba(${tint},0.2)`], [1, `rgba(${tint},0)`]]);
    if (!s.dusk) {
      g.save(); g.translate(x, y); g.rotate(t * 0.02);
      for (let i = 0; i < 12; i++) {
        g.rotate(TAU / 12);
        const len = big * (0.42 + 0.12 * Math.sin(t * 0.4 + i * 2)), q = g.createLinearGradient(0, 0, len, 0);
        q.addColorStop(0, "rgba(255,246,214,0.16)"); q.addColorStop(1, "rgba(255,246,214,0)");
        g.fillStyle = q; g.beginPath(); g.moveTo(0, 0); g.lineTo(len, -len * 0.07); g.lineTo(len, len * 0.07); g.fill();
      }
      g.restore();
    }
    if (!s.dusk) this.shade(); // over the glow and rays, under the sun itself
    const r = (s.dusk ? 44 : 34) * (w < 700 ? 0.75 : 1);
    glow(r * 2.4, [[0, "rgba(255,250,225,1)"], [0.38, s.dusk ? "rgba(255,214,140,1)" : "rgba(255,244,196,1)"], [0.44, `rgba(${tint},0.45)`], [1, `rgba(${tint},0)`]]);
  }
  moon() {
    const { g, s } = this, [x, y] = this.spot?.() ?? [this.w * 0.7, 124], r = this.w < 700 ? 24 : 30;
    const q = g.createRadialGradient(x, y, r * 0.8, x, y, r * 7);
    q.addColorStop(0, "rgba(200,215,255,0.3)"); q.addColorStop(1, "rgba(200,215,255,0)");
    g.fillStyle = q; g.fillRect(x - r * 7, y - r * 7, r * 14, r * 14);
    g.fillStyle = "#2c3a68"; g.beginPath(); g.arc(x, y, r, 0, TAU); g.fill();
    g.fillStyle = "#eef2ff"; g.fill(new Path2D(moonPath(x, y, r, s.moon)));
    g.fillStyle = "rgba(150,165,205,0.28)";
    for (const [dx, dy, k] of [[-0.3, -0.25, 0.2], [0.25, 0.1, 0.26], [-0.1, 0.45, 0.15]]) { g.beginPath(); g.arc(x + dx * r, y + dy * r, k * r, 0, TAU); g.fill(); }
  }
  stars(t) {
    const { g, w, h } = this, n = Math.min(220, (w * h) / 5200);
    for (let i = 0; i < n; i++) {
      const y = rnd(i + 400) ** 1.5 * h, a = (0.35 + 0.65 * rnd(i + 900)) * (0.7 + 0.3 * Math.sin(t * (0.6 + rnd(i) * 1.6) + i)) * (1 - (y / h) * 0.7);
      g.fillStyle = `rgba(255,255,255,${a})`; g.beginPath(); g.arc(rnd(i) * w, y, 0.5 + rnd(i + 70) * 1.1, 0, TAU); g.fill();
    }
    const k = mod(t, 14) / 0.9; // a shooting star now and then
    if (k < 1) {
      const n14 = Math.floor(t / 14), x = w * (0.15 + 0.5 * rnd(n14)) + k * 260, y = h * 0.08 + k * 90;
      const q = g.createLinearGradient(x - 90, y - 31, x, y);
      q.addColorStop(0, "rgba(255,255,255,0)"); q.addColorStop(1, `rgba(255,255,255,${Math.sin(k * Math.PI)})`);
      g.strokeStyle = q; g.lineWidth = 1.6; g.beginPath(); g.moveTo(x - 90, y - 31); g.lineTo(x, y); g.stroke();
    }
  }
  clouds(t) {
    const { g, w, h, s } = this;
    if (s.cloud < 12 || s.kind === "fog") return;
    const deck = s.cloud >= 80, dark = s.kind === "storm" ? "104,118,142" : s.kind === "rain" ? "140,156,176" : "";
    const color = dark || (!s.isDay ? "120,136,172" : s.dusk ? (deck ? "206,158,150" : "255,196,170") : deck ? "172,186,202" : "255,255,255");
    const n = Math.round((deck ? 15 : 3 + s.cloud / 9) * Math.max(0.55, Math.min(1.3, w / 1200)));
    const speed = (3 + Math.min(s.wind, 60) * 0.32) * s.blow, top = Math.min(h, 900);
    for (let i = 0; i < n; i++) {
      const near = 0.5 + rnd(i + 31) * 0.8, cw = (deck ? 620 : 420) * near * Math.max(0.62, Math.min(1.1, w / 1100)), ch = cw * 0.44;
      const x = mod(rnd(i + 5) * (w + cw) + t * speed * near, w + cw) - cw;
      const y = (deck ? -0.12 + rnd(i + 88) * 0.42 : 0.02 + rnd(i + 88) * 0.5) * top - ch * 0.3;
      g.globalAlpha = (deck ? 0.4 : 0.42) * (s.isDay ? 1 : 0.6) * (1 - Math.max(0, y) / (h * 1.2));
      g.drawImage(puff(i % 5, color), x, y, cw, ch);
    }
    g.globalAlpha = 1;
  }
  rain(t) {
    const { g, w, h, s } = this, slant = Math.min(0.5, s.wind / 90) * s.blow;
    g.lineCap = "round";
    for (const [layer, v, len, lw, a] of [[0, 620, 13, 0.8, 0.22], [1, 980, 22, 1.3, 0.36]]) {
      const n = Math.min(320, ((w * h) / 7000) * s.heavy);
      g.strokeStyle = `rgba(205,226,250,${a})`; g.lineWidth = lw; g.beginPath();
      for (let i = 0; i < n; i++) {
        const y = mod(rnd(i + layer * 500) * h + t * v * (0.85 + rnd(i) * 0.3), h + 40) - 20;
        const x = mod(rnd(i + 200 + layer * 500) * w + y * slant, w + 40) - 20;
        g.moveTo(x, y); g.lineTo(x - slant * len, y - len);
      }
      g.stroke();
    }
  }
  snow(t) {
    const { g, w, h, s } = this, n = Math.min(260, ((w * h) / 4800) * s.heavy);
    for (let i = 0; i < n; i++) {
      const z = rnd(i + 3), r = 0.9 + z * z * 3, v = 22 + z * 46;
      const y = mod(rnd(i + 60) * h + t * v, h + 20) - 10;
      const x = mod(rnd(i + 120) * w + Math.sin(t * (0.4 + rnd(i) * 0.7) + i) * 16 + t * s.wind * 0.7 * s.blow * (0.4 + z), w + 20) - 10;
      g.fillStyle = `rgba(255,255,255,${0.45 + z * 0.45})`; g.beginPath(); g.arc(x, y, r, 0, TAU); g.fill();
    }
  }
  lightning(t) {
    // One soft flash every 9 seconds, well under the limit for flashing content.
    const { g, w, h } = this, k = mod(t, 9), n = Math.floor(t / 9);
    if (k > 0.9) return;
    const a = (1 - k / 0.9) ** 2, x0 = w * (0.18 + 0.64 * rnd(n + 9)), len = Math.min(h * 0.6, 420);
    const q = g.createRadialGradient(x0, 40, 0, x0, 40, Math.max(w, h) * 0.55);
    q.addColorStop(0, `rgba(205,218,255,${0.42 * a})`); q.addColorStop(1, "rgba(205,218,255,0)");
    g.fillStyle = q; g.fillRect(0, 0, w, h);
    g.lineJoin = "round"; g.beginPath(); g.moveTo(x0, 0);
    for (let i = 1; i <= 9; i++) g.lineTo(x0 + (rnd(n * 20 + i) - 0.5) * 70 + i * 5, (len * i) / 9);
    g.strokeStyle = `rgba(190,205,255,${0.35 * a})`; g.lineWidth = 9; g.stroke();
    g.strokeStyle = `rgba(255,255,255,${a})`; g.lineWidth = 2.2; g.stroke();
  }
  fog(t) {
    const { g, w, h, s } = this;
    for (let i = 0; i < 9; i++) {
      const cw = w * (0.9 + rnd(i) * 0.8) + 300, ch = 130 + rnd(i + 8) * 170, y = (i / 9) * h - 40 + Math.sin(t * 0.12 + i) * 14;
      const x = mod(rnd(i + 40) * (w + cw) + t * (5 + rnd(i + 2) * 9) * (i % 2 ? 1 : -1), w + cw) - cw;
      g.globalAlpha = s.isDay ? 0.4 : 0.25; g.drawImage(puff(i % 5, "214,222,230"), x, y, cw, ch);
    }
    g.globalAlpha = 1;
  }
}
