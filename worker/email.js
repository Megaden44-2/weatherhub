// Sending email through Resend (resend.com), free tier: 100 emails a day, 3,000 a month.
// Needs the Worker secret RESEND_API_KEY (a "sending access" key for fairweather.megaden.cc);
// without it, email features stay hidden. EMAIL_FROM can override the sender.
//
// A daily count in D1 keeps the site under the free limit: alerts stop at ALERT_LIMIT, so the
// last few sends of the day are kept for confirmation emails.

const API = "https://api.resend.com/emails";
export const DAY_LIMIT = 95;
export const ALERT_LIMIT = 85;
export const SITE = "https://fairweather.megaden.cc";

export const emailEnabled = (env) => Boolean(env.RESEND_API_KEY);
const fromOf = (env) => env.EMAIL_FROM || "Fairweather <alerts@fairweather.megaden.cc>";

let ready = null;
function init(db) {
  ready ??= db.prepare("CREATE TABLE IF NOT EXISTS email_quota (day TEXT PRIMARY KEY, n INTEGER NOT NULL)").run()
    .catch((err) => { ready = null; throw err; });
  return ready;
}

// Takes one send from today's allowance (UTC day, as Resend counts). false when it's used up.
async function takeQuota(db, limit, now) {
  await init(db);
  const day = new Date(now).toISOString().slice(0, 10);
  await db.prepare("INSERT OR IGNORE INTO email_quota (day, n) VALUES (?, 0)").bind(day).run();
  const row = await db.prepare("UPDATE email_quota SET n = n + 1 WHERE day = ? AND n < ? RETURNING n").bind(day, limit).first();
  if (row) await db.prepare("DELETE FROM email_quota WHERE day < ?").bind(day).run();
  return Boolean(row);
}

// Sends one email. kind "alert" uses the smaller allowance. Returns "sent", "quota" or "failed".
export async function sendEmail(env, { to, subject, html, text, unsubscribe, kind = "alert" }, now = Date.now()) {
  if (!emailEnabled(env)) return "failed";
  if (!(await takeQuota(env.DB, kind === "alert" ? ALERT_LIMIT : DAY_LIMIT, now))) return "quota";
  const headers = {};
  if (unsubscribe) {
    // One-click unsubscribe (RFC 8058), which Gmail and Yahoo expect from senders.
    headers["List-Unsubscribe"] = `<${unsubscribe}>`;
    headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
  }
  const res = await fetch(API, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: fromOf(env), to: [to], subject, html, text, headers }),
  });
  if (res.ok) return "sent";
  console.error("resend", res.status, (await res.text()).slice(0, 300));
  return "failed";
}

// ---------- the email look ----------

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const BAND_COLORS = { Great: "#7fe3a5", Nice: "#d7ec74", Fair: "#ffcf6e", Poor: "#ff9a76" };
export const bandColor = (band) => BAND_COLORS[band] || "#d7ec74";

// A simple, table-based email (what mail apps render reliably). body is HTML; footer is HTML.
export function layout({ preheader = "", heading, body, button, footer }) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light"><title>${esc(heading)}</title></head>
<body style="margin:0;background:#eef2f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#17202b">
<div style="display:none;max-height:0;overflow:hidden">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef2f6"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:18px">
<tr><td style="padding:22px 24px 4px;font-size:15px;font-weight:700;letter-spacing:.2px">☀️ Fairweather</td></tr>
<tr><td style="padding:6px 24px 0"><h1 style="margin:0;font-size:22px;line-height:1.3">${esc(heading)}</h1></td></tr>
<tr><td style="padding:12px 24px 4px;font-size:15px;line-height:1.5">${body}</td></tr>
${button ? `<tr><td style="padding:14px 24px 22px"><a href="${esc(button.url)}" style="display:inline-block;background:#17202b;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 20px;border-radius:24px">${esc(button.label)}</a></td></tr>` : ""}
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px"><tr><td style="padding:14px 24px;font-size:12px;line-height:1.5;color:#5d6b7a">${footer}</td></tr></table>
</td></tr></table></body></html>`;
}
