// /top-25 share buttons, and a tall picture of the list (1080x1350, the shape Reddit and Instagram show
// best) drawn from the page's own data, so it always matches what the page says.
const data = JSON.parse(document.getElementById("t25Data").textContent);
const status = document.getElementById("t25Status");
const say = (text) => { status.textContent = text; };

const native = document.getElementById("t25Native");
if (navigator.share) {
  native.hidden = false;
  native.addEventListener("click", () => navigator.share({ title: data.title, url: data.url }).catch(() => {}));
}

document.getElementById("t25Copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(data.url);
    say("Link copied.");
  } catch {
    say(data.url);
  }
});

const W = 1080, H = 1350;
const C = { bg: "#0f1013", card: "#1a1c21", text: "#f3f4f6", muted: "#a4a9b4", line: "#2a2d34" };
const BANDS = [["great", "Great 80+"], ["nice", "Nice 60-79"], ["fair", "Fair 40-59"], ["poor", "Poor <40"]];
const COLOR = { great: data.colors.Great, nice: data.colors.Nice, fair: data.colors.Fair, poor: data.colors.Poor };

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.roundRect(x, y, w, h, r);
}

// Shrinks text until it fits in maxWidth.
function fit(g, text, weight, size, maxWidth) {
  for (let s = size; s > 12; s--) {
    g.font = `${weight} ${s}px Inter, sans-serif`;
    if (g.measureText(text).width <= maxWidth) return;
  }
}

export async function draw() {
  await Promise.all(["400", "600", "700"].map((w) => document.fonts.load(`${w} 24px Inter`))).catch(() => {});
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext("2d");
  g.fillStyle = C.bg;
  g.fillRect(0, 0, W, H);

  const pad = 64;
  g.textBaseline = "alphabetic";
  g.fillStyle = COLOR.great;
  g.font = "600 22px Inter, sans-serif";
  g.fillText("10 YEARS OF DAILY NOAA WEATHER", pad, 92);
  g.fillStyle = C.text;
  fit(g, "The 25 US cities with the", "700", 54, W - pad * 2);
  g.fillText("The 25 US cities with the", pad, 156);
  fit(g, "most great weather days", "700", 54, W - pad * 2);
  g.fillText("most great weather days", pad, 220);
  g.fillStyle = C.muted;
  g.font = "400 24px Inter, sans-serif";
  g.fillText(`${data.scope}. A great day scores 80+ out of 100.`, pad, 266);

  // Legend.
  let lx = pad;
  g.font = "400 20px Inter, sans-serif";
  for (const [k, label] of BANDS) {
    g.fillStyle = COLOR[k];
    roundRect(g, lx, 293, 16, 16, 4);
    g.fill();
    g.fillStyle = C.muted;
    g.fillText(label, lx + 24, 308);
    lx += 24 + g.measureText(label).width + 26;
  }

  // Rows.
  const top = 340, rowH = 36.5, nameW = 300, numW = 70;
  const barX = pad + 44 + nameW, barW = W - pad - numW - 16 - barX;
  data.rows.forEach((r, i) => {
    const y = top + i * rowH;
    const mid = y + rowH / 2;
    g.textBaseline = "middle";
    g.fillStyle = i < 3 ? C.text : C.muted;
    g.font = `${i < 3 ? 700 : 400} 21px Inter, sans-serif`;
    g.textAlign = "right";
    g.fillText(String(i + 1), pad + 30, mid);
    g.textAlign = "left";
    g.fillStyle = C.text;
    fit(g, `${r.city}, ${r.state}`, "600", 22, nameW - 10);
    g.fillText(`${r.city}, ${r.state}`, pad + 44, mid);
    // The year bar: great, nice, fair, poor days out of 365.
    g.save();
    roundRect(g, barX, mid - 9, barW, 18, 9);
    g.clip();
    let x = barX;
    for (const [k] of BANDS) {
      const w = (r[k] / 365) * barW;
      g.fillStyle = COLOR[k];
      g.fillRect(x, mid - 9, Math.max(0, w - 1.5), 18);
      x += w;
    }
    g.restore();
    g.fillStyle = C.text;
    g.font = "700 24px Inter, sans-serif";
    g.textAlign = "right";
    g.fillText(String(r.great), W - pad, mid);
    g.textAlign = "left";
  });
  g.textBaseline = "alphabetic";

  // Footer.
  const fy = H - 56;
  g.strokeStyle = C.line;
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(pad, fy - 40);
  g.lineTo(W - pad, fy - 40);
  g.stroke();
  g.fillStyle = C.muted;
  g.font = "400 20px Inter, sans-serif";
  g.fillText("Bars: one year of days.  Number: great days a year.", pad, fy);
  g.fillStyle = C.text;
  g.font = "600 22px Inter, sans-serif";
  g.textAlign = "right";
  g.fillText(new URL(data.url).host, W - pad, fy);
  g.textAlign = "left";
  return canvas;
}

document.getElementById("t25Image").addEventListener("click", async () => {
  say("Drawing…");
  const canvas = await draw();
  const blob = await new Promise((done) => canvas.toBlob(done, "image/png"));
  const file = new File([blob], "top-25-great-weather-cities.png", { type: "image/png" });
  // Phones: the share sheet can save it to Photos or post it straight away.
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: data.title });
      say("");
      return;
    } catch (e) {
      if (e.name === "AbortError") return say("");
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  say("Image saved.");
});
