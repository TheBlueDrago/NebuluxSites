// Nebulux Sites: people tell us the website they want, pay, and we build it.
// A Cloudflare Worker: static pages in /public, this file answers /api/*.
// Accounts: email + password, and every sign-up and log-in is confirmed with a 6-digit code
// sent by email (unless "Remember me" was ticked on that device, for 30 days).
// Storage: D1 (binding DB). Emails: Resend (secret RESEND_API_KEY). Admin page: secret ADMIN_KEY.

// Every payment is OFF until the owner says payments are set up (owner, 2026-12-21: "I don't want people
// to get scammed, and me too"). While it's false, no checkout opens and no Pay button or payment link
// is shown, even with STRIPE_SECRET_KEY set. To turn payments on: set it to true and push.
export let PAYMENTS_ON = false;
export const PAYMENTS_OFF = "Payments are turned off until they're set up. Nothing was charged.";
// For scripts/test-payments.mjs only; nothing else calls it.
export function setPaymentsForTests(on) { PAYMENTS_ON = !!on; }

// The packages and prices (US dollars). Change them here.
// price = the total; each plan's label says how it's paid.
export const PACKAGES = {
  monthly5: { name: "5 months", price: 245, label: "$49/month", small: "for 5 months", priority: "Standard priority", time: "about 1 month", blurb: "Pay a little at a time: $49 a month for 5 months. Lower priority, so it takes the longest." },
  monthly3: { name: "3 months", price: 225, label: "$75/month", small: "for 3 months", priority: "Faster priority", time: "about 2–3 weeks", blurb: "$75 a month for 3 months. We start sooner than the 5-month plan." },
  // Custom: for big websites (a company site, a large shop, lots of pages). There's no set price: the customer asks and picks
  // add-ons, the owner sets the price on the admin page and accepts, the customer accepts that price, pays $5, and work starts.
  // It goes ahead of every other plan.
  custom: { name: "Custom", price: 0, custom: true, label: "Custom price", small: "we send you the price first", priority: "Highest priority", time: "we tell you with your price", blurb: "For big websites: a company site, a large shop, or anything with lots of pages or special features. Tell us what you need and pick your add-ons. We send you one price, and you owe nothing until you accept it." },
  onetime: { name: "One time", price: 199, label: "$199", small: "one time", priority: "Top priority", time: "about 1–2 weeks", blurb: "Pay once and save. Your site goes first in line, so it's ready fastest." },
};
// Add-ons: extras a customer can pick when ordering. Their prices are added to the website's
// price (checked here, never trusted from the browser). Change them here.
export const ADDONS = {
  security: { name: "Extra security", price: 39, blurb: "Spam and bot protection on forms, security headers, safe settings for your host, and a security check before launch." },
  seo: { name: "Google & SEO setup", price: 29, blurb: "Titles, descriptions, sitemap and Google Search Console set up so people can find you." },
  rush: { name: "Rush delivery", price: 59, blurb: "We start right away and finish faster than your plan's normal time." },
  logo: { name: "Logo design", price: 35, blurb: "A simple, clean logo for your business, in all the sizes you need." },
};
// Messages: a customer gets FREE_MSGS free messages on each order. After that they buy
// MSG_BLOCK more for MSG_PRICE dollars on the Billing page (so people describe things up front).
const FREE_MSGS = 5, MSG_BLOCK = 10, MSG_PRICE = 1;
// When they run out: once payments are open they can buy more; while payments are off (PAYMENTS_ON) there's
// nothing to buy, so no price is shown and they're pointed to email support, which is always free.
const outOfMsgs = () => PAYMENTS_ON ? `You've used your messages. Get ${MSG_BLOCK} more for $${MSG_PRICE}.` : "You've used the messages for this order. Email support@nebuluxai.com (or reply to your order email) and we'll help.";
// A customer's first website: FIRST_OFF percent off the plan (not the add-ons), applied automatically.
const FIRST_OFF = 30, FIRST_DAYS = 2;
// Who still gets it: no earlier order that went ahead, and the account is under 2 days old.
async function firstDeal(db, userId) {
  const u = await db.prepare("SELECT created_at FROM users WHERE id = ?").bind(userId).first();
  const ends = u ? Date.parse(u.created_at) + FIRST_DAYS * 86400000 : 0;
  if (!ends || ends < Date.now()) return { ok: false, ends: 0 };
  const before = await db.prepare("SELECT id FROM orders WHERE user_id = ? AND status != 'cancelled' LIMIT 1").bind(userId).first();
  return { ok: !before, ends };
}
const DEPOSIT = 5;
// How a Custom price can be paid, once the owner has set it. Paying over weeks costs a little more, never more than
// $50 extra: 3 weeks adds 10% (at most $25), 5 weeks adds 20% (at most $50). So a $250 website is $275 over 3 weeks
// and $300 over 5 weeks. The plan also sets the priority: one time first, then 3 weeks, then 5 weeks.
// Weekly plans are paid a week at a time once the website is finished. The customer gets the ZIP the day it's finished
// (owner 2026-12-23) and goes on paying, one payment each week, until the full price is paid. A plan can't be cancelled.
export const PAY_PLANS = {
  onetime: { name: "One time", weeks: 1, rank: 0, pct: 0, cap: 0, priority: "Top priority", blurb: "Pay once. Your website goes first in line." },
  weeks3: { name: "3 weeks", weeks: 3, rank: 1, pct: 10, cap: 25, priority: "Faster priority", blurb: "Three weekly payments. We start after every one-time website." },
  weeks5: { name: "5 weeks", weeks: 5, rank: 2, pct: 20, cap: 50, priority: "Standard priority", blurb: "Five weekly payments, the smallest each week. Standard priority." },
};
// The weekly payments after the $5 starting fee: the rest split as evenly as it goes, the bigger ones first,
// so they always add up to the total. A rest smaller than the number of weeks is paid in fewer weeks.
export function weeklyPays(total, weeks) {
  const rest = Math.max(0, Math.round(total) - DEPOSIT); if (!rest) return [];
  const n = Math.max(1, Math.min(weeks, rest)), q = Math.floor(rest / n), r = rest % n;
  return Array.from({ length: n }, (_, i) => q + (i < r ? 1 : 0));
}
export const payWords = (pays) => !pays.length ? "nothing more" : pays.every((x) => x === pays[0]) ? (pays.length === 1 ? "$" + pays[0] : pays.length + " weekly payments of $" + pays[0]) : "weekly payments of " + pays.map((x) => "$" + x).join(", ").replace(/, ([^,]*)$/, " and $1");
export function planTotals(price, firstOff = 0) {
  const base = Math.max(DEPOSIT, Math.round(price - price * (firstOff || 0) / 100));
  // a weekly plan only shows when every week is at least $5 (a $6 website is just paid once)
  return Object.fromEntries(Object.entries(PAY_PLANS).filter(([, p]) => p.weeks === 1 || base + Math.min(p.cap, Math.round(base * p.pct / 100)) - DEPOSIT >= 5 * p.weeks).map(([id, p]) => { const total = base + Math.min(p.cap, Math.round(base * p.pct / 100)); const pays = p.weeks > 1 ? weeklyPays(total, p.weeks) : []; return [id, { ...p, total, extra: total - base, pays, weekly: pays[0] || 0 }]; }));
}
// One price for a plan and its add-ons, worked out in one place: the order itself, the quote estimator
// on the home page (/api/quote) and the emails all use this, so they can never disagree.
// first: the new-account deal (FIRST_OFF percent off the plan, never the add-ons).
export function quoteFor(pkgId, addonIds = [], first = false) {
  const id = PACKAGES[pkgId] ? pkgId : "onetime", pkg = PACKAGES[id];
  const addons = [...new Set(Array.isArray(addonIds) ? addonIds : [])].filter((a) => ADDONS[a]);
  const off = first && !pkg.custom ? Math.round(pkg.price * FIRST_OFF / 100) : 0;
  const extras = addons.reduce((n, a) => n + ADDONS[a].price, 0);
  // Custom: the owner decides the price after reading the request, so there is no total yet (the add-ons are listed for them).
  if (pkg.custom) return { package: id, name: pkg.name, custom: true, addons, plan: 0, off: 0, extras, total: 0, deposit: DEPOSIT, rest: 0, months: 1, time: pkg.time, priority: pkg.priority };
  const total = pkg.price - off + extras, months = id === "monthly5" ? 5 : id === "monthly3" ? 3 : 1;
  return { package: id, name: pkg.name, addons, plan: pkg.price, off, extras, total, deposit: Math.min(DEPOSIT, total), rest: Math.max(0, total - DEPOSIT), months, time: pkg.time, priority: pkg.priority };
}
// Who gets the website's ZIP, and when (owner 2026-12-23). One payment: once the full price is paid ("complete").
// Weekly plans: as soon as the website is finished ("awaiting payment"). Once it was sent, it always stays
// downloadable. ZIP_SQL is the same rule for database searches.
export const paysWeekly = (o) => !!(o && PAY_PLANS[o.plan] && PAY_PLANS[o.plan].weeks > 1);
export const canHaveZip = (o) => !!o && o.status !== "cancelled" && (o.status === "complete" || !!o.zip_mailed || (paysWeekly(o) && o.status === "awaiting payment"));
const WEEKLY_PLANS = Object.keys(PAY_PLANS).filter((k) => PAY_PLANS[k].weeks > 1).map((k) => "'" + k + "'").join(", ");
const ZIP_SQL = `(status != 'cancelled' AND (status = 'complete' OR zip_mailed = 1 OR (status = 'awaiting payment' AND plan IN (${WEEKLY_PLANS}))))`;
// Where an order is, in the four steps the customer sees: 1 requested, 2 in progress, 3 preview ready, 4 delivered
// (0 = cancelled). "Preview ready" means there is something to look at: a preview while it's being built, or it's
// finished and waiting for the rest of the price. A weekly plan's website is delivered as soon as it's finished.
export const STAGES = ["Requested", "In progress", "Preview ready", "Delivered"];
export function stageOf(o) {
  const st = o && o.status;
  if (st === "cancelled") return 0;
  if (st === "complete") return 4;
  if (st === "awaiting payment") return paysWeekly(o) ? 4 : 3;
  if (st === "building") return o.has_preview || o.preview_url ? 3 : 2;
  return 1;
}
// The order flow: in review -> (you accept) awaiting deposit -> (they pay $5) building ->
// (you finish) awaiting payment -> complete. Customers get an email when you accept and when
// it's finished; you get an email for every new request and every "I've paid". On a weekly plan the
// website's ZIP goes to the customer at "awaiting payment", and it's "complete" once every week is paid.
// Custom plan only: in review -> (you set the price and accept) awaiting approval -> (they accept the price) awaiting deposit -> as above.
const STATUSES = ["in review", "awaiting approval", "awaiting deposit", "building", "awaiting payment", "complete", "cancelled"];
const SITE = "https://nebuluxsites.thebluedragonstriker.workers.dev";
// Every email also has a branded HTML version: the text in a card, links turned into buttons.
function mailHtml(subject, text) {
  const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const body = esc(text).split(/\n{2,}/).map((p) => {
    const link = p.match(/^(.*?)(https:\/\/\S+)\s*$/s);
    if (link && link[2].startsWith(SITE)) {
      const label = /billing/.test(link[2]) ? "Pay now" : /admin/.test(link[2]) ? "Open the admin page" : "Open my account";
      return (link[1].trim() ? `<p style="margin:0 0 14px">${link[1].trim().replace(/\n/g, "<br>")}</p>` : "") + `<p style="margin:6px 0 18px"><a href="${link[2]}" style="display:inline-block;padding:13px 22px;border-radius:12px;background:linear-gradient(100deg,#6b5bff,#d16cf5);color:#fff;font-weight:700;text-decoration:none">${label} &rarr;</a></p>`;
    }
    return `<p style="margin:0 0 14px">${p.replace(/\n/g, "<br>")}</p>`;
  }).join("");
  return `<div style="background:#0b0920;padding:32px 14px;font-family:Inter,Segoe UI,Arial,sans-serif"><div style="max-width:520px;margin:0 auto">
<p style="margin:0 0 18px;font-size:20px;font-weight:800;color:#fff;letter-spacing:-.02em">Nebulux Sites</p>
<div style="background:#16132e;border:1px solid #2c2654;border-radius:20px;padding:26px;color:#e9e5ff;font-size:16px;line-height:1.6">
<p style="margin:0 0 16px;font-size:20px;font-weight:800;color:#fff">${esc(subject)}</p>${body}</div>
<p style="margin:18px 4px 0;color:#8b84b8;font-size:12px">You're getting this because of your Nebulux Sites account. <a href="${SITE}/legal.html#privacy" style="color:#c4b5fd">Privacy</a></p>
</div></div>`;
}
// Resend's free plan sends 100 emails a day and 2 a second. "Too many at once" (a payment sends three emails in a
// row) gets one more try a moment later. Returns "ok", "full" (the day's or month's emails are used up) or "failed".
async function resend(env, payload) {
  for (let i = 0; i < 2; i++) {
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from: env.MAIL_FROM || "Nebulux Sites <sites@nebuluxai.com>", ...payload }) }).catch(() => null);
    if (r && r.ok) return "ok";
    if (!r || r.status !== 429) return "failed";
    const e = await r.json().catch(() => ({}));
    if (/quota/i.test(String((e && e.name) || "") + " " + String((e && e.message) || ""))) return "full";
    await new Promise((res) => setTimeout(res, 1100));
  }
  return "failed";
}
async function mail(env, to, subject, text) {
  if (!env.RESEND_API_KEY || !to) return;
  await resend(env, { to: [to], subject, text, html: mailHtml(subject, text) });
}

// ---- finished websites' ZIP files: a saved copy that never goes away (owner 2026-12-21) ----
// Once an order is complete, its ZIP (from the website's GitHub repo or the owner's ZIP link) is saved
// here in pieces, so the customer can always download it again from their dashboard, even if the repo or
// link changes or goes away. It's also emailed to them, attached when it's small enough.
export const ZIP_PART = 1200000, ZIP_MAX = 40000000, ZIP_MAIL_MAX = 10000000;
const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => { const bin = atob(s), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
const zipName = (o) => (String(o.kind || "website").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "website") + "-" + String(o.id).toLowerCase() + ".zip";
const mb = (n) => (n / 1e6 >= 1 ? (n / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1e3)) + " KB");
async function fetchZip(env, o) {
  let r = null;
  try {
    if (o.github) r = env.GITHUB_TOKEN
      ? await fetch(`https://api.github.com/repos/${o.github}/zipball`, { headers: { authorization: "Bearer " + env.GITHUB_TOKEN, "user-agent": "nebulux-sites" } })
      : await fetch(`https://codeload.github.com/${o.github}/zip/HEAD`, { headers: { "user-agent": "nebulux-sites" } });
    else if (/^https:\/\//.test(o.zip_url || "")) r = await fetch(o.zip_url, { headers: { "user-agent": "nebulux-sites" } });
  } catch { return null; }
  if (!r || !r.ok) return null;
  if (+(r.headers.get("content-length") || 0) > ZIP_MAX) return { tooBig: true };
  const u8 = new Uint8Array(await r.arrayBuffer());
  if (u8.length > ZIP_MAX) return { tooBig: true };
  if (u8.length < 22 || u8[0] !== 0x50 || u8[1] !== 0x4b) return null; // not a ZIP file
  return { bytes: u8 };
}
// A new copy only replaces the old one once all of it is saved, so a failed save never loses the ZIP.
async function saveZip(env, db, o) {
  const got = await fetchZip(env, o);
  if (!got || !got.bytes) return got;
  const tmp = o.id + "~new";
  await db.prepare("DELETE FROM zips WHERE order_id = ?").bind(tmp).run();
  for (let i = 0, n = 0; i < got.bytes.length; i += ZIP_PART, n++) await db.prepare("INSERT INTO zips (order_id, n, data) VALUES (?, ?, ?)").bind(tmp, n, b64(got.bytes.subarray(i, i + ZIP_PART))).run();
  await db.batch([
    db.prepare("DELETE FROM zips WHERE order_id = ?").bind(o.id),
    db.prepare("UPDATE zips SET order_id = ? WHERE order_id = ?").bind(o.id, tmp),
    db.prepare("UPDATE orders SET zip_name = ?, zip_size = ?, zip_saved_at = ? WHERE id = ?").bind(zipName(o), got.bytes.length, Date.now(), o.id),
  ]);
  return got;
}
async function loadZip(db, id) {
  const r = await db.prepare("SELECT data FROM zips WHERE order_id = ? ORDER BY n").bind(id).all();
  const parts = (r.results || []).map((x) => unb64(String(x.data || "")));
  if (!parts.length) return null;
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0; for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const PUT_ONLINE = "To put it online for free, go to nebuluxai.com, log in, open Website Designer, press New website, choose Upload ZIP and pick the file (best for one-page websites). For websites with several pages, use Cloudflare Pages (also free) or any other host. Then connect your domain. Reply to this email if you get stuck.";
// Saves the ZIP (unless it's saved already and no fresh copy is asked for) and emails it to the customer:
// attached when it's small enough, and always with the dashboard link where it stays until they delete their account.
// after: something to add below it (a weekly plan's payments).
async function deliverZip(env, db, id, { intro = "", subject = "Your website is ready to download!", fresh = false, after = "" } = {}) {
  const o = await db.prepare("SELECT id, kind, status, plan, github, zip_url, zip_saved_at, zip_mailed, email, name FROM orders WHERE id = ?").bind(id).first();
  if (!canHaveZip(o)) return { ok: false, error: "This website can't be sent yet: a weekly plan gets its ZIP when the website is finished, one payment gets it when it's fully paid." };
  if (!o.github && !o.zip_url && !o.zip_saved_at) return { ok: false, error: "Connect the website's GitHub repo (or add a ZIP link) first." };
  if (o.zip_mailed && !fresh) return { ok: true, already: true };
  let bytes = null, got = null;
  if (fresh || !o.zip_saved_at) { got = await saveZip(env, db, o); bytes = got && got.bytes; }
  const why = got && got.tooBig ? "The ZIP is bigger than " + mb(ZIP_MAX) + ", so it couldn't be saved." : "The GitHub repo or ZIP link didn't give a ZIP file.";
  // A new copy was asked for but couldn't be made: keep the saved one, send nothing, and say why.
  if (fresh && !bytes && o.zip_saved_at) return { ok: false, error: why + " The customer still has the copy saved before." };
  if (!bytes && o.zip_saved_at) bytes = await loadZip(db, o.id);
  if (!bytes) await mail(env, env.OWNER_EMAIL, `Couldn't save the ZIP for ${o.id}`, `${why} ${o.name || "The customer"} (${o.email}) can't download their website until it's fixed. Fix the repo or link, then press Send ZIP again on the admin page:\n\n${SITE}/admin.html`);
  const name = zipName(o), attach = !!bytes && bytes.length <= ZIP_MAIL_MAX;
  const text = `Hi ${o.name || "there"},\n\n${intro ? intro + "\n\n" : ""}${attach ? `Your website is attached to this email as a ZIP file (${name}).` : bytes ? "Your website's ZIP file is too big to attach to an email, so download it from your dashboard." : "Your website's ZIP file will be on your dashboard. We'll email you as soon as it's ready."}\n\nIt stays on your dashboard, so you can download it again any time:\n${SITE}/account.html\n\n${after ? after + "\n\n" : ""}${PUT_ONLINE}\n\nNebulux Sites`;
  if (env.RESEND_API_KEY && o.email) await resend(env, { to: [o.email], subject, text, html: mailHtml(subject, text), ...(attach ? { attachments: [{ filename: name, content: b64(bytes) }] } : {}) });
  if (bytes) await db.prepare("UPDATE orders SET zip_mailed = 1 WHERE id = ?").bind(o.id).run();
  return { ok: !!bytes, saved: !!bytes, attached: attach, size: bytes ? bytes.length : 0, error: bytes ? "" : "Couldn't get the ZIP from the GitHub repo or ZIP link." };
}

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function hashPassword(pw, salt) {
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100000 }, key, 256));
}
const sameText = async (a, b) => (await sha(String(a))) === (await sha(String(b)));
const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const cleanEmail = (e) => String(e || "").trim().toLowerCase().slice(0, 254);
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(e);
const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
function cookie(req, name) { const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|; )" + name + "=([^;]+)")); return m ? m[1] : ""; }
const WEAK = new Set(["password","password1","password123","12345678","123456789","1234567890","qwertyuiop","qwerty123","iloveyou","11111111","00000000","abcdefgh","abc12345","letmein1","football","baseball","sunshine","princess","welcome1","admin123","passw0rd","12341234","87654321","asdfghjk","nebulux1","nebuluxsites"]);
const badPw = (pw) => pw.length < 8 ? "Use at least 8 characters for your password." : pw.length > 200 ? "That password is too long." : WEAK.has(pw.toLowerCase()) ? "That password is too easy to guess. Pick a different one." : "";
const setCookie = (name, value, days) => `${name}=${value}; Path=/; Max-Age=${Math.round(days * 86400)}; HttpOnly; Secure; SameSite=Lax`;

// a light per-network limit (Cloudflare's free cache)
async function allow(key, max, sec) {
  try {
    const slot = Math.floor(Date.now() / 1000 / sec), req = new Request(`https://limits.nebuluxsites/${encodeURIComponent(key)}/${slot}`);
    const hit = await caches.default.match(req), n = hit ? Number(await hit.text()) || 0 : 0;
    if (n >= max) return false;
    await caches.default.put(req, new Response(String(n + 1), { headers: { "cache-control": `max-age=${sec}` } }));
  } catch (e) {}
  return true;
}

// What the customer owes right now: the $5 starting fee after we accept a request, then the rest
// (one payment, or one month at a time on the monthly plans) once the website is finished.
const INSTALL = { monthly5: 49, monthly3: 75 };
const instFor = (o) => { const p = PAY_PLANS[o.plan]; if (p && p.weeks > 1) { const pays = weeklyPays(o.price || 0, p.weeks); let paid = Math.max(0, (o.paid_total || 0) - DEPOSIT), k = 0; while (k < pays.length && paid >= pays[k]) { paid -= pays[k]; k++; } const n = k < pays.length ? pays[k] - paid : 0; return [n, `weekly payment ${Math.min(k + 1, pays.length)} of ${pays.length} ($${n})`]; } const m = INSTALL[o.package]; return m ? [m, `monthly payment ($${m}/month)`] : [0, ""]; };
function billFor(o) {
  const paid = o.paid_total || 0, left = Math.max(0, (o.price || 0) - paid);
  if (o.status === "awaiting deposit" && left > 0) return { due: "deposit", amount: Math.min(5, left), label: "starting fee", paid, left };
  if (o.status === "awaiting payment" && left > 0) {
    const [n, lab] = instFor(o);
    return { due: "rest" + Math.round(paid), amount: n ? Math.min(n, left) : left, label: n ? lab : "the rest of the price", paid, left };
  }
  return { due: "", amount: 0, label: "", paid, left };
}

// Emails only ask for money while payments are open. While they're off, they say there's nothing to pay yet: the
// Terms promise that no payment link is sent.
const NO_PAY_YET = "Payments are turned off for now, so there's nothing to pay yet. We'll email you when you can pay on our website, and we'll never ask you to pay any other way.";
const payPart = (id, ask) => PAYMENTS_ON ? `${ask}\n\nPay here: ${SITE}/billing.html?id=${encodeURIComponent(id)}` : NO_PAY_YET;
// A weekly plan's payments, in words: what's due now, what's left, and that they go on until it's all paid.
const usd = (n) => "$" + Number(n || 0).toFixed(2).replace(/\.00$/, "");
function weeklyPart(o) {
  const b = billFor({ ...o, status: "awaiting payment" });
  if (!(b.left > 0)) return "";
  const after = Math.max(0, b.left - b.amount);
  return `${PAYMENTS_ON ? "Your weekly payments start now and go on" : "Your weekly payments start once payments open, and go on"}, one each week, until the full price of ${usd(o.price)} is paid. ` + payPart(o.id, `This week's payment is ${usd(b.amount)}${after > 0 ? `, and ${usd(after)} is left after it` : ", the last one"}.`);
}

// The website being built lives in a GitHub repo ("owner/repo"); the live preview and the ZIP come
// straight from it, so every push updates the customer's preview by itself. Public repos work as
// is; for private ones add a GITHUB_TOKEN secret (read-only access to the repo's contents).
function ghRepo(v) {
  const m = String(v || "").trim().replace(/\.git$/, "").match(/^(?:https?:\/\/github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/);
  return m ? m[1] + "/" + m[2] : "";
}
const TYPES = { html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css", js: "text/javascript", mjs: "text/javascript", json: "application/json", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", txt: "text/plain; charset=utf-8", xml: "application/xml" };
async function ghFile(env, repo, file) {
  const enc = file.split("/").map(encodeURIComponent).join("/");
  const r = env.GITHUB_TOKEN
    ? await fetch(`https://api.github.com/repos/${repo}/contents/${enc}`, { headers: { authorization: "Bearer " + env.GITHUB_TOKEN, accept: "application/vnd.github.raw", "user-agent": "nebulux-sites" } })
    : await fetch(`https://raw.githubusercontent.com/${repo}/HEAD/${enc}`, { headers: { "user-agent": "nebulux-sites" }, cf: { cacheTtl: 30 } });
  return r.ok ? r : null;
}

const previewKey = async (env, id) => (await sha("preview:" + id + ":" + (env.ADMIN_KEY || env.RESEND_API_KEY || ""))).slice(0, 24);

// Customer photos: only real images (checked by their first bytes, not just the name), 1.5 MB at most.
const PHOTO_MAX = 20, PHOTO_TYPES = { "image/jpeg": [0xff, 0xd8, 0xff], "image/png": [0x89, 0x50, 0x4e, 0x47], "image/gif": [0x47, 0x49, 0x46, 0x38], "image/webp": [0x52, 0x49, 0x46, 0x46] };
function photoBytes(type, data) {
  const magic = PHOTO_TYPES[type]; if (!magic || typeof data !== "string" || data.length > 2100000) return null;
  let bin; try { bin = atob(data); } catch { return null; }
  if (bin.length < 12 || bin.length > 1572864) return null;
  const b = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
  if (!magic.every((v, i) => b[i] === v)) return null;
  if (type === "image/webp" && String.fromCharCode(b[8], b[9], b[10], b[11]) !== "WEBP") return null;
  return b;
}
const photoResponse = (row) => new Response(new Uint8Array(row.data), { headers: { "content-type": row.type, "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" } });

// ---- activity log for the owner's admin page: sign-ins, new accounts, requests, payments, messages ----
// Kept for the newest 5,000 events. Place comes from Cloudflare (city, region, country); device from the browser name.
function deviceOf(ua) {
  ua = String(ua || "");
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "Mac" : /CrOS/.test(ua) ? "Chromebook" : /Linux/.test(ua) ? "Linux" : "";
  const br = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  return [br, os].filter(Boolean).join(" on ") || "Unknown device";
}
// ---- visit counts: numbers only (table hits). For each day and page, how many times it was opened and how
// many visits started there. No cookies, no internet addresses, nothing about a person: the browser itself says
// "this is the first page of this visit" (public/help.js). Steps ("@order-sent") are counted the same way, by
// the server, for the admin page's "where people stop".
const HIT_PAGES = { "/": "/", "/index": "/", "/ready": "/ready", "/examples": "/examples", "/account": "/account", "/billing": "/billing", "/legal": "/legal", "/whats-new": "/whats-new" };
export const hitPath = (raw) => {
  const p = String(raw || "").slice(0, 120).split(/[?#]/)[0].toLowerCase().replace(/\.html$/, "").replace(/\/+$/, "") || "/";
  return HIT_PAGES[p] || (p.startsWith("/demo/") ? "/demo" : null);
};
export async function countHit(db, path, first = false, now = Date.now()) {
  if (!path) return;
  await db.prepare("INSERT INTO hits (day, path, n, uniq) VALUES (?, ?, 1, ?) ON CONFLICT (day, path) DO UPDATE SET n = n + 1, uniq = uniq + excluded.uniq").bind(new Date(now).toISOString().slice(0, 10), path, first ? 1 : 0).run().catch(() => {});
}
const FUNNEL = [["visitors", "Visited"], ["/account", "Opened the account page"], ["@signup-done", "Made an account"], ["@order-sent", "Sent a request"], ["@paid", "Paid"]];
export async function hitStats(db, span = 14, now = Date.now()) {
  const from = new Date(now - (span - 1) * 86400000).toISOString().slice(0, 10);
  const rows = (await db.prepare("SELECT day, path, n, uniq FROM hits WHERE day >= ?").bind(from).all()).results || [];
  const days = {}, pages = {}, steps = {};
  for (let i = 0; i < span; i++) days[new Date(now - (span - 1 - i) * 86400000).toISOString().slice(0, 10)] = { views: 0, visitors: 0 };
  let visitors = 0;
  for (const r of rows) {
    if (r.path[0] === "@") { steps[r.path] = (steps[r.path] || 0) + r.n; continue; }
    if (days[r.day]) { days[r.day].views += r.n; days[r.day].visitors += r.uniq; }
    pages[r.path] = (pages[r.path] || 0) + r.n; visitors += r.uniq;
  }
  return {
    days: Object.entries(days).map(([day, d]) => ({ day, ...d })),
    pages: Object.entries(pages).sort((a, b) => b[1] - a[1]).map(([path, views]) => ({ path, views })),
    funnel: FUNNEL.map(([k, label]) => ({ label, n: k === "visitors" ? visitors : k[0] === "@" ? steps[k] || 0 : pages[k] || 0 })),
  };
}
async function logAct(env, req, kind, u, extra = "") {
  try {
    const cf = req.cf || {};
    await env.DB.prepare("INSERT INTO activity (at, kind, user_id, email, name, ip, place, device, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(new Date().toISOString(), kind, (u && u.id) || "", (u && u.email) || "", (u && u.name) || "", req.headers.get("cf-connecting-ip") || "", [cf.city, cf.region, cf.country].filter(Boolean).join(", "), deviceOf(req.headers.get("user-agent")), clip(extra, 200)).run();
    if (Math.random() < 0.05) await env.DB.prepare("DELETE FROM activity WHERE id <= (SELECT id FROM activity ORDER BY id DESC LIMIT 1 OFFSET 5000)").run();
  } catch {}
}
const userById = (env, id) => env.DB.prepare("SELECT id, email, name FROM users WHERE id = ?").bind(id).first();
// Emails the owner banned (owner 2026-12-23): they can't sign up, log in, get a code or use Google sign-in, and a
// session they already had stops working. The list is the banned_emails table (email, at), added to by the owner.
// A ban lasts 12 months, as the Privacy Policy says; then the email comes off the list (ensure() deletes it).
export const BAN_DAYS = 365;
async function emailBanned(db, email) {
  const e = String(email || "").trim().toLowerCase();
  if (!e) return false;
  const r = await db.prepare("SELECT 1 AS b FROM banned_emails WHERE email = ? AND at > ?").bind(e, Date.now() - BAN_DAYS * 86400000).first().catch(() => null);
  return !!r;
}
const BANNED = { error: "This email can't be used on Nebulux Sites. If you think this is a mistake, contact support@nebuluxai.com." };

// ---- ready-made websites: sites the owner already built, for sale ----
// Buying starts with a request (an order with package "readymade"); the owner accepts it, then they pay as usual.
export const READY_EXTRAS = {
  rename: { name: "Change the name", price: 5, blurb: "We put your business name on the website instead of ours." },
  protect: { name: "Extra protection", price: 25, blurb: "We add extra security to the website's code so it's much harder to hack or spam: safer forms, stricter security settings and protection against bots." },
};
const READY_SEED = [
  ["golden-batch", "Golden Batch", "A warm, cozy cookie shop website made to sell. Big photos, a clear menu and order buttons everywhere, so visitors turn into customers.", "/ex-goldenbatch.jpg", "/demo/golden-batch/",
    "Home page with a big headline and Order button\nCookie menu with photos, flavors and prices\nBuild-a-dozen box page\nThe Craft (your story) page\nReviews section\nFAQ\nCatering page\nCart and checkout pages (you connect your own payments)"],
  ["krivian-bakery", "Krivian Bakery", "A complete bakery store: customers pick a flavor and a pack, sign in with Google and check out for pickup. Live and working at krivianbakery.com.", "/ex-krivian.jpg", "https://krivianbakery.com/",
    "Photo slideshow you can swipe\nFlavor menu with photos (8 flavors)\nPacks of 4, 8 and 12 with prices\nCart and pickup checkout\nGoogle sign-in and account menu\nHow it works and FAQ sections\nPrivacy, Terms and Allergens pages\nFriendly 404 page"],
];

let ready = false;
async function ensure(db) {
  if (ready) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT, pw_hash TEXT, pw_salt TEXT, verified INTEGER DEFAULT 0, created_at TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS codes (email TEXT PRIMARY KEY, code_hash TEXT, expires INTEGER, tries INTEGER DEFAULT 0)"),
    db.prepare("CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT, expires INTEGER)"),
    db.prepare("CREATE TABLE IF NOT EXISTS trusted (token_hash TEXT PRIMARY KEY, user_id TEXT, expires INTEGER)"),
    db.prepare("CREATE TABLE IF NOT EXISTS promos (code TEXT PRIMARY KEY, percent INTEGER, uses INTEGER DEFAULT 0, max_uses INTEGER DEFAULT 0, expires INTEGER DEFAULT 0, active INTEGER DEFAULT 1, created_at TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS reviews (order_id TEXT PRIMARY KEY, user_id TEXT, name TEXT, business TEXT, stars INTEGER, text TEXT, approved INTEGER DEFAULT 0, at TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS upgrades (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, user_id TEXT, text TEXT, status TEXT DEFAULT 'asked', price INTEGER DEFAULT 0, at TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS listings (id TEXT PRIMARY KEY, title TEXT, blurb TEXT, price INTEGER DEFAULT 0, image TEXT, demo TEXT, active INTEGER DEFAULT 1, sort INTEGER DEFAULT 0, created_at TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, kind TEXT, user_id TEXT, email TEXT, name TEXT, ip TEXT, place TEXT, device TEXT, extra TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS photos (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, user_id TEXT, type TEXT, data BLOB, size INTEGER, at TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, sender TEXT, text TEXT, at TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS waitlist (email TEXT PRIMARY KEY, created_at TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS hits (day TEXT NOT NULL, path TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, uniq INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, path))"),
    db.prepare("CREATE TABLE IF NOT EXISTS feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, text TEXT, email TEXT, name TEXT, page TEXT, at TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS payments (ppid TEXT PRIMARY KEY, order_id TEXT, user_id TEXT, amount REAL, kind TEXT, created_at TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS zips (order_id TEXT NOT NULL, n INTEGER NOT NULL, data TEXT, PRIMARY KEY (order_id, n))"),
    db.prepare("CREATE TABLE IF NOT EXISTS banned_emails (email TEXT PRIMARY KEY, at INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, user_id TEXT, email TEXT, name TEXT, package TEXT, price INTEGER, kind TEXT, details TEXT, pages TEXT, deadline TEXT, links TEXT, status TEXT, pay_link TEXT, note TEXT, created_at TEXT, updated_at TEXT)"),
  ]);
  await db.prepare("DELETE FROM banned_emails WHERE at <= ?").bind(Date.now() - BAN_DAYS * 86400000).run().catch(() => {});
  await db.prepare("ALTER TABLE users ADD COLUMN signup_net TEXT DEFAULT ''").run().catch(() => {});
  for (const c of ["pay_session TEXT DEFAULT ''", "pay_due TEXT DEFAULT ''", "progress INTEGER DEFAULT 0", "claimed TEXT DEFAULT ''", "preview_html TEXT DEFAULT ''", "zip_url TEXT DEFAULT ''", "zip_name TEXT DEFAULT ''", "zip_size INTEGER DEFAULT 0", "zip_saved_at INTEGER DEFAULT 0", "zip_mailed INTEGER DEFAULT 0", "paid_total REAL DEFAULT 0", "github TEXT DEFAULT ''", "addons TEXT DEFAULT ''", "wish TEXT DEFAULT ''", "msg_credits INTEGER DEFAULT 5", "live_url TEXT DEFAULT ''", "admin_hidden INTEGER DEFAULT 0", "user_hidden INTEGER DEFAULT 0", "promo TEXT DEFAULT ''", "price_before INTEGER DEFAULT 0", "preview_url TEXT DEFAULT ''", "updates TEXT DEFAULT '[]'", "plan TEXT DEFAULT ''", "first_off INTEGER DEFAULT 0"]) await db.prepare("ALTER TABLE orders ADD COLUMN " + c).run().catch(() => {});
  // The first ready-made websites. Only added once: after that the owner edits them on the admin page.
  await db.prepare("ALTER TABLE listings ADD COLUMN includes TEXT DEFAULT ''").run().catch(() => {});
  await db.batch(READY_SEED.map(([id, title, blurb, image, demo, inc], i) =>
    db.prepare("INSERT OR IGNORE INTO listings (id, title, blurb, price, image, demo, active, sort, created_at, includes) VALUES (?, ?, ?, 0, ?, ?, 1, ?, ?, ?)").bind(id, title, blurb, image, demo, i, new Date().toISOString(), inc))).catch(() => {});
  // the first version had short descriptions and no list: fill those in (never over the owner's own edits)
  await db.batch(READY_SEED.map(([id, , blurb, , , inc]) =>
    db.prepare("UPDATE listings SET blurb = CASE WHEN length(blurb) < 100 THEN ? ELSE blurb END, includes = ? WHERE id = ? AND (includes IS NULL OR includes = '')").bind(blurb, inc, id))).catch(() => {});
  // Golden Batch got a live demo you can click through (public/demo/golden-batch); only filled in where the owner hasn't set one.
  await db.prepare("UPDATE listings SET demo = '/demo/golden-batch/' WHERE id = 'golden-batch' AND (demo IS NULL OR demo = '')").run().catch(() => {});
  ready = true;
}

// The "I'm not a robot" check (Cloudflare Turnstile, the same widget as nebuluxai.com) on the two forms
// that send emails, sign-up and Forgot password, so bots can't make accounts in bulk or fill inboxes.
// On once both keys are set: TURNSTILE_SITE_KEY (public, in wrangler.toml) and TURNSTILE_SECRET (a secret).
const turnstileOn = (env) => !!(env.TURNSTILE_SECRET && env.TURNSTILE_SITE_KEY);
async function turnstileOk(env, req, token) {
  if (!turnstileOn(env)) return true;
  if (!token || typeof token !== "string" || token.length > 2048) return false;
  try {
    const form = new FormData();
    form.append("secret", env.TURNSTILE_SECRET); form.append("response", token);
    const ip = req.headers.get("cf-connecting-ip"); if (ip) form.append("remoteip", ip);
    const j = await (await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form })).json();
    return !!j.success;
  } catch {
    return true; // Cloudflare's check itself is down: don't lock everyone out (the rate limits still apply)
  }
}
const ROBOT = { error: "Please finish the \"I'm not a robot\" check and try again.", code: "turnstile" };
async function sendCode(env, email) {
  if (!env.RESEND_API_KEY) throw Object.assign(new Error("Email isn't set up yet. Please try again later."), { status: 503 });
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  await env.DB.prepare("INSERT OR REPLACE INTO codes (email, code_hash, expires, tries) VALUES (?, ?, ?, 0)").bind(email, await sha(code), Date.now() + 10 * 60000).run();
  const r = await resend(env, {
    to: [email], subject: `${code} is your Nebulux Sites code`,
    text: `Your Nebulux Sites code is ${code}\n\nIt works for 10 minutes. If you didn't try to sign in, you can ignore this email.`,
    html: `<div style="font-family:system-ui,sans-serif;max-width:420px;margin:auto;padding:24px;color:#0f172a"><h2>Your Nebulux Sites code</h2><p style="font-size:34px;font-weight:800;letter-spacing:6px">${code}</p><p>It works for 10 minutes. If you didn't try to sign in, you can ignore this email.</p></div>`,
  });
  if (r === "full") throw Object.assign(new Error("We've sent all the emails we can for today, so we can't send your code right now. Please try again tomorrow."), { status: 503 });
  if (r !== "ok") throw Object.assign(new Error("We couldn't send the email. Please try again in a minute."), { status: 502 });
}
async function startSession(env, userId, remember, req, how) {
  if (req) await logAct(env, req, "login", await userById(env, userId), how);
  const token = randomHex(32);
  // The server forgets the session when the browser would (1 day, or 30 with Remember me), and clears out old ones.
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires) VALUES (?, ?, ?)").bind(await sha(token), userId, Date.now() + (remember ? 30 : 1) * 86400000).run();
  await env.DB.prepare("DELETE FROM sessions WHERE expires < ?").bind(Date.now()).run().catch(() => {});
  const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
  headers.append("set-cookie", setCookie("ns_session", token, remember ? 30 : 1));
  if (remember) {
    const t = randomHex(32);
    await env.DB.prepare("INSERT INTO trusted (token_hash, user_id, expires) VALUES (?, ?, ?)").bind(await sha(t), userId, Date.now() + 30 * 86400000).run();
    headers.append("set-cookie", setCookie("ns_trust2", t, 30));
  }
  return new Response(JSON.stringify({ ok: true }), { headers });
}
async function currentUser(env, req) {
  const t = cookie(req, "ns_session"); if (!t) return null;
  const s = await env.DB.prepare("SELECT user_id, expires FROM sessions WHERE token_hash = ?").bind(await sha(t)).first();
  if (!s || s.expires < Date.now()) return null;
  const u = await env.DB.prepare("SELECT id, email, name FROM users WHERE id = ?").bind(s.user_id).first();
  return u && (await emailBanned(env.DB, u.email)) ? null : u;
}
async function trustedFor(env, req, userId) {
  const t = cookie(req, "ns_trust2"); if (!t) return false;
  const row = await env.DB.prepare("SELECT user_id, expires FROM trusted WHERE token_hash = ?").bind(await sha(t)).first();
  return !!(row && row.user_id === userId && row.expires > Date.now());
}

async function api(req, env, path) {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const db = env.DB;
  if (path === "/api/packages") return json({ packages: PACKAGES, addons: ADDONS, firstOff: FIRST_OFF, deposit: DEPOSIT, payPlans: PAY_PLANS, orderable: ["custom"] });
  // The quote estimator: the same sum an order uses. ?package=onetime&addons=seo,logo&first=1
  if (path === "/api/quote") {
    const q = new URL(req.url).searchParams;
    return json({ quote: quoteFor(q.get("package") || "onetime", (q.get("addons") || "").split(",").filter(Boolean), q.get("first") === "1"), firstOff: FIRST_OFF });
  }
  // "Report a bug / request a feature" (the button in the Help box on every page): kept for the admin page and emailed to the owner.
  if (path === "/api/feedback" && req.method === "POST") {
    if (body.website) return json({ ok: true }); // a hidden field only bots fill in
    if (!(await allow("feedback:" + ip, 5, 3600))) return json({ error: "That's a lot of messages. Please try again in an hour." }, 429);
    const kind = body.kind === "feature" ? "feature" : "bug", text = clip(String(body.text || "").trim(), 2000);
    if (text.length < 5) return json({ error: "Please write a little more." }, 400);
    const u = await currentUser(env, req), email = u ? u.email : cleanEmail(body.email);
    if (email && !validEmail(email)) return json({ error: "That email doesn't look right." }, 400);
    const where = clip(String(body.page || ""), 120).replace(/[^\w\-./#?=&]/g, "");
    await db.prepare("INSERT INTO feedback (kind, text, email, name, page, at) VALUES (?, ?, ?, ?, ?, ?)").bind(kind, text, email || "", u ? u.name : "", where, new Date().toISOString()).run();
    await mail(env, env.OWNER_EMAIL, kind === "bug" ? "Bug report on Nebulux Sites" : "Feature request on Nebulux Sites", `${u ? u.name + " (" + u.email + ")" : email || "A visitor (no email)"} sent a ${kind === "bug" ? "bug report" : "feature request"}${where ? " from " + where : ""}:\n\n${text}\n\nAll of them are on the admin page: ${SITE}/admin.html`).catch(() => {});
    return json({ ok: true });
  }
  // Reviews: only from customers whose website is finished, and only shown after the owner approves.
  if (path === "/api/reviews") {
    const r = await db.prepare("SELECT name, business, stars, text, at FROM reviews WHERE approved = 1 ORDER BY at DESC LIMIT 12").all().catch(() => ({ results: [] }));
    return json({ reviews: r.results || [] }, 200, { "cache-control": "public, max-age=300" });
  }
  if (path === "/api/review" && req.method === "POST") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    const o = await db.prepare("SELECT id, kind FROM orders WHERE id = ? AND user_id = ? AND " + ZIP_SQL).bind(clip(body.id, 20), u.id).first();
    if (!o) return json({ error: "You can review a website once it's finished." }, 400);
    if (!(await allow("review:" + u.id, 5, 3600))) return json({ error: "You've sent a few reviews already. Please wait a bit." }, 429);
    const stars = Math.max(1, Math.min(5, Math.round(+body.stars || 0)));
    const text = clip(String(body.text || "").trim(), 600);
    if (text.length < 10) return json({ error: "Write a sentence or two about your experience." }, 400);
    await logAct(env, req, "review", u, o.id);
    await db.prepare("INSERT OR REPLACE INTO reviews (order_id, user_id, name, business, stars, text, approved, at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)").bind(o.id, u.id, clip(String(u.name || "A customer").split(" ")[0], 40), clip(o.kind || "", 60), stars, text, new Date().toISOString()).run();
    await mail(env, env.OWNER_EMAIL, `New ${stars}-star review from ${u.name}`, `${"★".repeat(stars)}\n\n${text}\n\nApprove it to show it on the homepage: ${SITE}/admin.html`);
    return json({ ok: true });
  }

  // ---- Continue with Google (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET secrets) ----
  if (path === "/api/google") {
    const origin = new URL(req.url).origin;
    if (!env.GOOGLE_CLIENT_ID) return Response.redirect(origin + "/account.html?google=off", 302);
    const state = randomHex(16), g = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    for (const [k, v] of Object.entries({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: origin + "/api/google/callback", response_type: "code", scope: "openid email profile", state, prompt: "select_account" })) g.searchParams.set(k, v);
    return new Response(null, { status: 302, headers: { location: g.toString(), "set-cookie": setCookie("ns_gstate", state, 1) } });
  }
  if (path === "/api/google/callback") {
    const u = new URL(req.url), origin = u.origin, bad = Response.redirect(origin + "/account.html?google=fail", 302);
    const code = u.searchParams.get("code"), state = u.searchParams.get("state");
    if (!code || !state || !(await sameText(state, cookie(req, "ns_gstate") || ""))) return bad;
    const tok = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET || "", redirect_uri: origin + "/api/google/callback", grant_type: "authorization_code" }) }).then((r) => r.json()).catch(() => ({}));
    if (!tok.access_token) return bad;
    const info = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: "Bearer " + tok.access_token } }).then((r) => r.json()).catch(() => ({}));
    if (!info.email || !info.email_verified) return bad;
    const email = String(info.email).toLowerCase();
    if (await emailBanned(db, email)) return new Response(null, { status: 302, headers: { location: origin + "/account.html?google=banned", "set-cookie": setCookie("ns_gstate", "", 0) } });
    let user = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
    if (!user) { user = { id: randomHex(12) }; await db.prepare("INSERT INTO users (id, email, name, pw_hash, pw_salt, verified, created_at, signup_net) VALUES (?, ?, ?, '', '', 1, ?, ?)").bind(user.id, email, clip(info.name || email.split("@")[0], 60), new Date().toISOString(), "").run(); await logAct(env, req, "signup", await userById(env, user.id), "with Google"); }
    else await db.prepare("UPDATE users SET verified = 1 WHERE id = ?").bind(user.id).run();
    if (!(await trustedFor(env, req, user.id))) {
      await sendCode(env, email);
      return new Response(null, { status: 302, headers: { location: origin + "/account.html?code=" + encodeURIComponent(email), "set-cookie": setCookie("ns_gstate", "", 0) } });
    }
    const res = await startSession(env, user.id, true, req, "Google (remembered device)"), h = new Headers(res.headers);
    h.set("location", origin + "/account.html"); h.append("set-cookie", setCookie("ns_gstate", "", 0));
    return new Response(null, { status: 302, headers: h });
  }

  // ---- accounts ----
  // the public site key, when the check is on (account.html shows it on sign-up and Forgot password)
  if (path === "/api/turnstile") return json({ site_key: turnstileOn(env) ? env.TURNSTILE_SITE_KEY : null });
  if (path === "/api/signup" && req.method === "POST") {
    if (!(await allow("signup:" + ip, 10, 3600))) return json({ error: "Too many tries. Please wait a while." }, 429);
    if (!(await turnstileOk(env, req, body.turnstile_token))) return json(ROBOT, 400);
    const email = cleanEmail(body.email), pw = String(body.password || ""), name = clip(body.name, 80).trim();
    if (!validEmail(email)) return json({ error: "Enter a real email address." }, 400);
    if (await emailBanned(db, email)) return json(BANNED, 403);
    if (badPw(pw)) return json({ error: badPw(pw) }, 400);
    if (!name) return json({ error: "Tell us your name." }, 400);
    const existing = await db.prepare("SELECT id, verified FROM users WHERE email = ?").bind(email).first();
    if (existing && existing.verified) return json({ error: "There's already an account with this email. Log in instead." }, 400);
    const salt = randomHex(16), hash = await hashPassword(pw, salt);
    if (existing) await db.prepare("UPDATE users SET name = ?, pw_hash = ?, pw_salt = ? WHERE id = ?").bind(name, hash, salt, existing.id).run();
    else await db.prepare("INSERT INTO users (id, email, name, pw_hash, pw_salt, verified, created_at, signup_net) VALUES (?, ?, ?, ?, ?, 0, ?, ?)").bind(randomHex(12), email, name, hash, salt, new Date().toISOString(), "").run();
    await sendCode(env, email);
    return json({ needCode: true });
  }
  if (path === "/api/login" && req.method === "POST") {
    const email = cleanEmail(body.email);
    if (!(await allow("login:" + ip, 30, 900)) || !(await allow("login:" + email, 10, 900))) return json({ error: "Too many tries. Please wait 15 minutes." }, 429);
    if (await emailBanned(db, email)) return json(BANNED, 403);
    const u = await db.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
    if (u && !u.pw_hash) return json({ error: "This account uses Google. Press Continue with Google." }, 400);
    if (!u || String(body.password || "").length > 200 || !(await sameText(await hashPassword(String(body.password || ""), u.pw_salt), u.pw_hash))) {
      await logAct(env, req, "failed", u || { email }, u ? "wrong password" : "no account with this email");
      return json({ error: "Wrong email or password." }, 401);
    }
    // a device that ticked "Remember me" skips the code
    if (u.verified && (await trustedFor(env, req, u.id))) return startSession(env, u.id, true, req, "password (remembered device)");
    await sendCode(env, email);
    return json({ needCode: true });
  }
  if (path === "/api/verify" && req.method === "POST") {
    const email = cleanEmail(body.email);
    if (!(await allow("verify:" + ip, 30, 900))) return json({ error: "Too many tries. Please wait 15 minutes." }, 429);
    if (await emailBanned(db, email)) return json(BANNED, 403);
    const c = await db.prepare("SELECT * FROM codes WHERE email = ?").bind(email).first();
    if (!c || c.expires < Date.now() || c.tries >= 5) return json({ error: "That code has expired. Send a new one." }, 400);
    // Each guess uses up one of the 5 tries before it's checked, so guesses sent all at once can't get extra tries.
    const tried = await db.prepare("UPDATE codes SET tries = tries + 1 WHERE email = ? AND tries < 5").bind(email).run();
    if (!tried.meta || !tried.meta.changes) return json({ error: "That code has expired. Send a new one." }, 400);
    if (!(await sameText(await sha(String(body.code || "").trim()), c.code_hash))) {
      return json({ error: "That code isn't right. Check the email and try again." }, 400);
    }
    await db.prepare("DELETE FROM codes WHERE email = ?").bind(email).run();
    const u = await db.prepare("SELECT id, verified FROM users WHERE email = ?").bind(email).first();
    if (!u) return json({ error: "Please sign up again." }, 400);
    await db.prepare("UPDATE users SET verified = 1 WHERE id = ?").bind(u.id).run();
    if (!u.verified) await countHit(db, "@signup-done");
    if (!u.verified) await logAct(env, req, "signup", await userById(env, u.id), "with email");
    return startSession(env, u.id, !!body.remember, req, u.verified ? "email code" : "new account");
  }
  if (path === "/api/resend" && req.method === "POST") {
    const email = cleanEmail(body.email);
    if (!(await allow("resend:" + email, 4, 3600))) return json({ error: "Too many codes. Please wait a while." }, 429);
    const u = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
    if (u && !(await emailBanned(db, email))) await sendCode(env, email);
    return json({ ok: true });
  }
  // Forgot password: an emailed code, then a new password. Every device is signed out after.
  // The answer is the same whether or not the email has an account (so it can't be used to find accounts).
  if (path === "/api/reset/start" && req.method === "POST") {
    const email = cleanEmail(body.email);
    if (!(await allow("reset:" + ip, 10, 3600)) || !(await allow("reset:" + email, 4, 3600))) return json({ error: "Too many tries. Please wait a while." }, 429);
    if (!(await turnstileOk(env, req, body.turnstile_token))) return json(ROBOT, 400);
    const u = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
    if (u && !(await emailBanned(db, email))) await sendCode(env, email).catch(() => {});
    return json({ ok: true });
  }
  if (path === "/api/reset/finish" && req.method === "POST") {
    const email = cleanEmail(body.email), pw = String(body.password || "");
    if (!(await allow("verify:" + ip, 30, 900))) return json({ error: "Too many tries. Please wait 15 minutes." }, 429);
    if (await emailBanned(db, email)) return json(BANNED, 403);
    if (badPw(pw)) return json({ error: badPw(pw) }, 400);
    const c = await db.prepare("SELECT * FROM codes WHERE email = ?").bind(email).first();
    if (!c || c.expires < Date.now() || c.tries >= 5) return json({ error: "That code has expired. Send a new one." }, 400);
    // Each guess uses up one of the 5 tries before it's checked, so guesses sent all at once can't get extra tries.
    const tried = await db.prepare("UPDATE codes SET tries = tries + 1 WHERE email = ? AND tries < 5").bind(email).run();
    if (!tried.meta || !tried.meta.changes) return json({ error: "That code has expired. Send a new one." }, 400);
    if (!(await sameText(await sha(String(body.code || "").trim()), c.code_hash))) {
      return json({ error: "That code isn't right. Check the email and try again." }, 400);
    }
    const u = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
    if (!u) return json({ error: "That code has expired. Send a new one." }, 400);
    const salt = randomHex(16), hash = await hashPassword(pw, salt);
    await db.batch([
      db.prepare("DELETE FROM codes WHERE email = ?").bind(email),
      db.prepare("UPDATE users SET pw_hash = ?, pw_salt = ?, verified = 1 WHERE id = ?").bind(hash, salt, u.id),
      db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(u.id),
      db.prepare("DELETE FROM trusted WHERE user_id = ?").bind(u.id),
    ]);
    await mail(env, email, "Your Nebulux Sites password was changed", "Your password was just changed, and every device was signed out. If this wasn't you, reset it again right away from the log-in page.");
    return startSession(env, u.id, false, req, "after a password reset");
  }
  // Account: sign out on every device, or delete the account (and its orders) for good.
  if (path === "/api/account/logout-all" && req.method === "POST") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    await db.batch([db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(u.id), db.prepare("DELETE FROM trusted WHERE user_id = ?").bind(u.id)]);
    return json({ ok: true }, 200, { "set-cookie": setCookie("ns_session", "", 0) });
  }
  if (path === "/api/account/delete" && req.method === "POST") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    if (cleanEmail(body.email) !== u.email) return json({ error: "Type your email exactly to confirm." }, 400);
    const busy = await db.prepare("SELECT id, status, price, paid_total FROM orders WHERE user_id = ? AND status NOT IN ('complete', 'cancelled', 'in review') LIMIT 1").bind(u.id).first();
    if (busy) return json({ error: busy.status === "awaiting payment" ? `${usd(Math.max(0, (busy.price || 0) - (busy.paid_total || 0)))} is still left to pay for your website (${busy.id}). You can delete your account once it's fully paid. Questions? Email support@nebuluxai.com.` : `You have a website in the works (${busy.id}). You can delete your account once it's finished and paid, or email support@nebuluxai.com to stop it.` }, 400);
    // Everything about them goes. Only what was paid and when is kept, for our records (the Privacy Policy says so).
    await db.batch([
      db.prepare("DELETE FROM zips WHERE order_id IN (SELECT id FROM orders WHERE user_id = ?)").bind(u.id),
      db.prepare("DELETE FROM messages WHERE order_id IN (SELECT id FROM orders WHERE user_id = ?)").bind(u.id),
      db.prepare("DELETE FROM upgrades WHERE user_id = ?").bind(u.id),
      db.prepare("DELETE FROM reviews WHERE user_id = ?").bind(u.id),
      db.prepare("DELETE FROM feedback WHERE email = ?").bind(u.email),
      db.prepare("DELETE FROM waitlist WHERE email = ?").bind(u.email),
      db.prepare("DELETE FROM activity WHERE user_id = ? OR email = ?").bind(u.id, u.email),
      db.prepare("DELETE FROM orders WHERE user_id = ?").bind(u.id),
      db.prepare("DELETE FROM photos WHERE user_id = ?").bind(u.id),
      db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(u.id),
      db.prepare("DELETE FROM trusted WHERE user_id = ?").bind(u.id),
      db.prepare("DELETE FROM codes WHERE email = ?").bind(u.email),
      db.prepare("DELETE FROM users WHERE id = ?").bind(u.id),
    ]);
    if (env.AIDB) await env.AIDB.prepare("DELETE FROM site_orders WHERE email = ?").bind(u.email).run().catch(() => {});
    // the owner's activity list says that an account was deleted, not whose
    await db.prepare("INSERT INTO activity (at, kind, user_id, email, name, ip, place, device, extra) VALUES (?, 'deleted', '', '', '', '', '', '', '')").bind(new Date().toISOString()).run().catch(() => {});
    // one last email, so an account is never deleted without its owner knowing
    await mail(env, u.email, "Your Nebulux Sites account was deleted", `Hi ${u.name || "there"},\n\nYour Nebulux Sites account and your orders were deleted, as you asked. You won't get any more emails from us.\n\nIf you didn't ask for this, reply to this email right away.`).catch(() => {});
    return json({ ok: true }, 200, { "set-cookie": setCookie("ns_session", "", 0) });
  }
  if (path === "/api/logout" && req.method === "POST") {
    const t = cookie(req, "ns_session");
    const who = await currentUser(env, req); if (who) await logAct(env, req, "logout", who);
    if (t) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha(t)).run();
    return json({ ok: true }, 200, { "set-cookie": setCookie("ns_session", "", 0) });
  }
  if (path === "/api/hit" && req.method === "POST") {
    // crawlers aren't visitors, and one browser in a loop can't fill the table (the address is only used for this throttle)
    if (!/bot|crawl|spider|preview|headless|lighthouse|facebookexternalhit|whatsapp/i.test(req.headers.get("user-agent") || "") && (await allow("hit:" + ip, 90, 60))) await countHit(db, hitPath(body.p), body.f === true);
    return json({ ok: true });
  }
  if (path === "/api/me") return json({ user: await currentUser(env, req) });
  // Download my data: everything we keep about this account, in one file.
  if (path === "/api/account/export" && req.method === "GET") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    if (!(await allow("export:" + u.id, 6, 3600))) return json({ error: "You've downloaded your data a few times just now. Try again in an hour." }, 429);
    const all = (sql, ...b) => db.prepare(sql).bind(...b).all().then((r) => r.results || []).catch(() => []);
    const row = await db.prepare("SELECT email, name, created_at FROM users WHERE id = ?").bind(u.id).first();
    const [orders, messages, upgradesList, reviewsList, payments, photos, feedback, activity] = await Promise.all([
      all("SELECT id, package, price, kind, details, pages, deadline, links, addons, status, progress, paid_total, created_at, updated_at FROM orders WHERE user_id = ?", u.id),
      all("SELECT m.order_id, m.sender, m.text, m.at FROM messages m JOIN orders o ON o.id = m.order_id WHERE o.user_id = ? ORDER BY m.id", u.id),
      all("SELECT order_id, text, status, price, at FROM upgrades WHERE user_id = ?", u.id),
      all("SELECT order_id, business, stars, text, at FROM reviews WHERE user_id = ?", u.id),
      all("SELECT order_id, amount, kind, created_at FROM payments WHERE user_id = ?", u.id),
      all("SELECT order_id, type, size, at FROM photos WHERE user_id = ?", u.id),
      all("SELECT kind, text, page, at FROM feedback WHERE email = ?", u.email),
      all("SELECT at, kind, place, device, ip, extra FROM activity WHERE user_id = ? ORDER BY id DESC", u.id),
    ]);
    await logAct(env, req, "exported data", u);
    const file = { about: "Everything Nebulux Sites keeps about your account. Card details are never stored by us (Stripe handles payments).", exported_at: new Date().toISOString(), account: row || { email: u.email, name: u.name }, requests: orders, messages, update_requests: upgradesList, reviews: reviewsList, payments, photos_you_uploaded: photos, bug_reports_and_ideas: feedback, account_activity: activity };
    return new Response(JSON.stringify(file, null, 2), { headers: { "content-type": "application/json", "content-disposition": 'attachment; filename="nebulux-sites-my-data.json"', "cache-control": "no-store" } });
  }

  // ---- orders ----
  if (path === "/api/order" && req.method === "POST") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    if (!(await allow("order:" + u.id, 10, 3600))) return json({ error: "Too many orders at once. Please wait a while." }, 429);
    body.package = "custom"; // every new website gets its own price (the old fixed plans stay only for older orders)
    // One website at a time: a new request only once the last one is finished or declined.
    const busy = await db.prepare("SELECT id FROM orders WHERE user_id = ? AND status NOT IN ('complete', 'cancelled') LIMIT 1").bind(u.id).first();
    if (busy) return json({ error: `You already have a website in the works (${busy.id}). You can request another one when it's finished and paid.` }, 400);
    const pkg = PACKAGES[body.package]; if (!pkg) return json({ error: "Pick a package." }, 400);
    const details = clip(body.details, 4000).trim();
    if (details.length < 20) return json({ error: "Tell us a bit more about the website you want (at least a sentence or two)." }, 400);
    const id = "NS-" + randomHex(4).toUpperCase(), now = new Date().toISOString();
    // First website (no earlier order that went ahead): 30% off the plan.
    const deal = await firstDeal(db, u.id);
    const q = quoteFor(body.package, body.addons, deal.ok), extras = q.addons, total = q.total;
    // The insert itself checks there's no other website in the works, so two requests at once can't both get in.
    const made = await db.prepare("INSERT INTO orders (id, user_id, email, name, package, price, kind, details, pages, deadline, links, status, pay_link, note, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ? WHERE NOT EXISTS (SELECT 1 FROM orders WHERE user_id = ? AND status NOT IN ('complete', 'cancelled'))")
      .bind(id, u.id, u.email, u.name, body.package, total, clip(body.kind, 80), details, "", clip(body.deadline, 40), clip(body.links, 600), "in review", now, now, u.id).run();
    if (!made.meta || !made.meta.changes) return json({ error: "You already have a website in the works. You can request another one when it's finished and paid." }, 400);
    if (extras.length) await db.prepare("UPDATE orders SET addons = ? WHERE id = ?").bind(extras.join(","), id).run();
    // a new account's first website: the deal comes off the price the owner sets
    if (deal.ok) await db.prepare("UPDATE orders SET first_off = ? WHERE id = ?").bind(FIRST_OFF, id).run();
    await countHit(db, "@order-sent");
    const wish = clip(String(body.wish || "").trim(), 1500);
    if (wish) await db.prepare("UPDATE orders SET wish = ? WHERE id = ?").bind(wish, id).run();
    if (env.AIDB) await env.AIDB.prepare("ALTER TABLE site_orders ADD COLUMN status TEXT DEFAULT 'in review'").run().catch(() => {});
    if (env.AIDB) await env.AIDB.batch([
      env.AIDB.prepare("CREATE TABLE IF NOT EXISTS site_orders (id TEXT PRIMARY KEY, name TEXT, email TEXT, package TEXT, price INTEGER, kind TEXT, details TEXT, created_at TEXT, status TEXT DEFAULT 'in review')"),
      env.AIDB.prepare("INSERT OR IGNORE INTO site_orders (id, name, email, package, price, kind, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(id, u.name, u.email, pkg.name, pkg.price, clip(body.kind, 80), clip(details, 600), now),
    ]).catch(() => {});
    await mail(env, env.OWNER_EMAIL, `New ${pkg.custom ? "CUSTOM " : ""}request ${id}: ${pkg.name}`, `${u.name} (${u.email}) sent a request (${pkg.label} ${pkg.small}${extras.length ? " + " + extras.map((a) => ADDONS[a].name + " ($" + ADDONS[a].price + ")").join(", ") : ""}, ${pkg.custom ? "no price yet: set it in Price on the admin page, then press Accept and they get it to approve" : "$" + total + " total"}).

${details}${wish ? "\n\nAnything else they want: " + wish : ""}

Accept it on the admin page: ${SITE}/admin.html (press Accept).`);
    await logAct(env, req, "request", u, `${id} · ${pkg.name} · $${total}`);
    return json({ ok: true, id });
  }
  // ---- billing: Stripe's checkout page, the same as Nebulux AI's ----
  // While payments are turned off (PAYMENTS_ON, owner 2026-12-21) nothing here starts a payment: no
  // Stripe checkout, and no payment link the owner typed on an order is shown either.
  // Card numbers never touch this server. Stripe's page asks for the full billing address and offers
  // card, Cash App Pay, Klarna and bank (whatever is on in the Stripe dashboard). Amounts always come
  // from the order here, never from the browser, and a payment only counts after Stripe says it's PAID
  // for the right order and amount. A bank payment takes a few days, so its checkout is remembered on
  // the order and looked up again each time the Billing page opens. Secret: STRIPE_SECRET_KEY.
  if (path === "/api/billing" || path === "/api/pay/checkout" || path === "/api/pay/confirm") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    const id = clip(body.id || new URL(req.url).searchParams.get("id"), 20);
    const o = await db.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ?").bind(id, u.id).first();
    if (!o) return json({ error: "We couldn't find that order." }, 404);
    const buyWhat = String(body.buy || new URL(req.url).searchParams.get("buy") || "");
    const buyMsgs = buyWhat === "msgs";
    const upId = /^upd\d+$/.test(buyWhat) ? +buyWhat.slice(3) : 0;
    const up = upId ? await db.prepare("SELECT * FROM upgrades WHERE id = ? AND order_id = ? AND status = 'quoted'").bind(upId, o.id).first() : null;
    if (upId && !up) return json({ error: "That update isn't waiting for payment." }, 400);
    const bill = up ? { due: "upd" + up.id, amount: up.price, label: "website update", paid: o.paid_total || 0, left: 0 } : buyMsgs ? { due: "msgs", amount: MSG_PRICE, label: `${MSG_BLOCK} more messages`, paid: o.paid_total || 0, left: Math.max(0, (o.price || 0) - (o.paid_total || 0)) } : billFor(o);
    if (path === "/api/billing") {
      return json({ order: { id: o.id, kind: o.kind, package: o.package, status: o.status, price: o.price, promo: o.promo || "", price_before: o.price_before || 0 }, ...bill, stripe: PAYMENTS_ON && !!env.STRIPE_SECRET_KEY, pending: PAYMENTS_ON ? (o.pay_session && o.pay_due === bill.due && o.pay_session) || "" : "", pay_link: PAYMENTS_ON ? o.pay_link || "" : "", payments_off: !PAYMENTS_ON, email: u.email, name: u.name });
    }
    if (!PAYMENTS_ON) return json({ error: PAYMENTS_OFF }, 503);
    if (!env.STRIPE_SECRET_KEY) return json({ error: "Payments aren't set up yet. Nothing was charged." }, 503);
    if (!bill.amount) return json({ error: "Nothing to pay right now." }, 400);
    if (!(await allow("pay:" + u.id, 30, 3600))) return json({ error: "Too many tries. Please wait a bit." }, 429);
    const stripe = (p, form) => fetch("https://api.stripe.com/v1/" + p, { method: form ? "POST" : "GET", headers: { authorization: "Bearer " + env.STRIPE_SECRET_KEY, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, body: form ? new URLSearchParams(form) : undefined }).then((x) => x.json()).catch(() => ({}));
    const cents = Math.round(bill.amount * 100);
    if (path === "/api/pay/checkout") {
      const back = `${SITE}/billing.html?id=${encodeURIComponent(o.id)}${buyWhat ? "&buy=" + encodeURIComponent(buyWhat) : ""}`;
      const s = await stripe("checkout/sessions", {
        mode: "payment",
        success_url: back + "&session={CHECKOUT_SESSION_ID}",
        cancel_url: back,
        client_reference_id: u.id,
        customer_email: u.email,
        billing_address_collection: "required",
        "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][product_data][name]": `Nebulux Sites: ${bill.label}`,
        "line_items[0][price_data][unit_amount]": String(cents),
        "line_items[0][quantity]": "1",
        "metadata[source]": "nebulux-sites",
        "metadata[order_id]": o.id,
        "metadata[due]": bill.due,
        "metadata[user_id]": u.id,
      });
      if (!s.url) return json({ error: "Couldn't start the payment. Nothing was charged. Please try again." }, 502);
      return json({ url: s.url });
    }
    // confirm: check with Stripe that it really went through
    const ppid = String(body.session || "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 200);
    if (!ppid.startsWith("cs_")) return json({ error: "Missing payment." }, 400);
    if (await db.prepare("SELECT 1 FROM payments WHERE ppid = ?").bind(ppid).first()) return json({ ok: true, already: true });
    const cs = await stripe("checkout/sessions/" + ppid);
    if (cs.currency !== "usd" || cs.amount_total !== cents || !cs.metadata || cs.metadata.order_id !== o.id || cs.metadata.due !== bill.due || cs.client_reference_id !== u.id) return json({ error: "The payment didn't go through. Please try again." }, 400);
    if (cs.payment_status !== "paid") {
      // Finished at Stripe but not paid yet: only a payment Stripe says is still processing counts as waiting.
      // If the bank refused it, it's forgotten, so they can pay again.
      const pi = cs.status === "complete" && cs.payment_intent ? await stripe("payment_intents/" + String(cs.payment_intent).replace(/[^A-Za-z0-9_]/g, "")) : null;
      const waiting = !!pi && pi.status === "processing";
      // A bank payment: remembered on the order, so the Billing page can check it again and nobody pays twice.
      await db.prepare("UPDATE orders SET pay_session = ?, pay_due = ? WHERE id = ?").bind(waiting ? ppid : "", waiting ? bill.due : "", o.id).run();
      return waiting ? json({ error: "Your bank is confirming the payment, which usually takes a few days. Come back to this page after that.", processing: true }, 202) : json({ error: "The payment didn't go through. Please try again." }, 400);
    }
    if (o.pay_session) await db.prepare("UPDATE orders SET pay_session = '', pay_due = '' WHERE id = ?").bind(o.id).run();
    const paid = cs.amount_total / 100;
    const now = new Date().toISOString();
    // Claim this payment first: if two requests arrive at once, only one of them gets to use it.
    const claim = await db.prepare("INSERT OR IGNORE INTO payments (ppid, order_id, user_id, amount, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(ppid, o.id, u.id, paid, bill.due, now).run();
    if (!claim.meta || !claim.meta.changes) return json({ ok: true, already: true });
    await logAct(env, req, "paid", u, `$${paid} · ${o.id} · ${bill.due}`);
    if (up) {
      await db.batch([
        db.prepare("UPDATE upgrades SET status = 'paid' WHERE id = ?").bind(up.id),
      ]);
      await mail(env, env.OWNER_EMAIL, `${o.id}: update paid ($${paid.toFixed(2)})`, `${u.name} paid $${paid.toFixed(2)} for this update:\n\n${up.text}\n\nMark it done on the admin page when it's finished: ${SITE}/admin.html`);
      return json({ ok: true, update: true });
    }
    if (bill.due === "msgs") {
      await db.batch([
        db.prepare("UPDATE orders SET msg_credits = COALESCE(msg_credits, 0) + ? WHERE id = ?").bind(MSG_BLOCK, o.id),
      ]);
      return json({ ok: true, messages: MSG_BLOCK });
    }
    const total = (o.paid_total || 0) + paid;
    const left = Math.max(0, (o.price || 0) - total);
    const next = bill.due === "deposit" ? "building" : left > 0 ? "awaiting payment" : "complete";
    await db.batch([
      db.prepare("UPDATE orders SET paid_total = ?, status = ?, claimed = '', updated_at = ? WHERE id = ?").bind(total, next, now, o.id),
    ]);
    if (env.AIDB) await env.AIDB.prepare("UPDATE site_orders SET status = ? WHERE id = ?").bind(next, o.id).run().catch(() => {});
    await countHit(db, "@paid");
    await mail(env, env.OWNER_EMAIL, `${o.id}: ${u.name} paid $${paid.toFixed(2)}`, `${u.name} (${u.email}) paid $${paid.toFixed(2)} (${bill.label}) for ${o.id} by card.\n\n${bill.due === "deposit" ? "It's now set to \"building\". Time to start making it!" : left > 0 ? `$${left.toFixed(2)} is still left to pay.${paysWeekly(o) ? " They already have their website (weekly plan)." : ""}` : "It's fully paid and now complete, so it now shows in their Monitor tab. Add their live website address on the admin page so Monitor can check it."}\n\n${SITE}/admin.html`);
    if (next === "complete" && !o.github && !o.zip_url) await mail(env, env.OWNER_EMAIL, `${o.id} is paid but has no ZIP!`, `${u.name} (${u.email}) paid in full for ${o.id}, but there's no GitHub repo or ZIP link for it, so they can't download their website. Add it now on the admin page:\n\n${SITE}/admin.html`);
    await mail(env, u.email, `Payment received for ${o.id}`, `Hi ${u.name || "there"},\n\nWe got your payment of $${paid.toFixed(2)} (${bill.label}). Thank you!\n\n${bill.due === "deposit" ? "We're starting on your website now. You can watch the live preview on your account page." : left > 0 ? `$${left.toFixed(2)} is left to pay.${paysWeekly(o) ? ` Your next weekly payment is ${usd(instFor({ ...o, paid_total: total })[0])}, next week.` : ""}` : "Your website is fully paid. Download it from your account page."}\n\n${SITE}/account.html\n\nNebulux Sites`);
    if (next === "complete") await deliverZip(env, db, o.id);
    return json({ ok: true, status: next, left });
  }

  // ---- promo codes: a percentage off the website's price (like Nebulux AI's) ----
  // One code per order, used before the website is fully paid. The $5 starting fee stays $5;
  // the discount comes off the total, so the rest costs less.
  if (path === "/api/promo" && req.method === "POST") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    if (!(await allow("promo:" + u.id, 10, 3600))) return json({ error: "Too many tries. Please wait a bit." }, 429);
    const o = await db.prepare("SELECT id, price, promo, paid_total, status FROM orders WHERE id = ? AND user_id = ?").bind(clip(body.id, 20), u.id).first();
    if (!o) return json({ error: "We couldn't find that order." }, 404);
    if (o.promo) return json({ error: "This order already has a promo code." }, 400);
    if (!["in review", "awaiting deposit", "building", "awaiting payment"].includes(o.status)) return json({ error: "Promo codes can't be used on this order now." }, 400);
    const code = String(body.code || "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 24);
    const p = code && (await db.prepare("SELECT * FROM promos WHERE code = ?").bind(code).first());
    if (!p || !p.active || (p.max_uses && p.uses >= p.max_uses) || (p.expires && p.expires < Date.now())) return json({ error: "That code isn't valid." }, 400);
    const price = Math.max(Math.ceil(o.paid_total || 0), Math.round((o.price || 0) * (100 - p.percent) / 100));
    // Take one use of the code first, so a limited code can't go over its limit when several people use it at once.
    const took = await db.prepare("UPDATE promos SET uses = uses + 1 WHERE code = ? AND active = 1 AND (max_uses IS NULL OR max_uses = 0 OR uses < max_uses)").bind(code).run();
    if (!took.meta || !took.meta.changes) return json({ error: "That code isn't valid." }, 400);
    const done = await db.prepare("UPDATE orders SET promo = ?, price_before = price, price = ?, updated_at = ? WHERE id = ? AND (promo IS NULL OR promo = '')").bind(code, price, new Date().toISOString(), o.id).run();
    if (!done.meta || !done.meta.changes) {
      await db.prepare("UPDATE promos SET uses = MAX(0, uses - 1) WHERE code = ?").bind(code).run(); // give the use back
      return json({ error: "This order already has a promo code." }, 400);
    }
    // Nothing left to pay (like a 100% code): skip the payment step, and send the ZIP if the website is finished.
    if (price <= (o.paid_total || 0) && ["awaiting deposit", "awaiting payment"].includes(o.status)) {
      const next = o.status === "awaiting deposit" ? "building" : "complete";
      await db.prepare("UPDATE orders SET status = ? WHERE id = ?").bind(next, o.id).run();
      if (env.AIDB) await env.AIDB.prepare("UPDATE site_orders SET status = ? WHERE id = ?").bind(next, o.id).run().catch(() => {});
      await mail(env, env.OWNER_EMAIL, `${o.id}: promo code ${code} covered the rest`, `${u.name} (${u.email}) used the promo code ${code} (${p.percent}% off) on ${o.id}, so there's nothing left to pay. It's now set to "${next}"${next === "building" ? ": time to start making it." : "."}\n\n${SITE}/admin.html`).catch(() => {});
      if (next === "complete") await deliverZip(env, db, o.id, { intro: "Your promo code covered the rest of the price, so your website is fully paid.", subject: "Your website is all yours" });
    }
    return json({ ok: true, percent: p.percent, price });
  }

  if (path === "/api/paid" && req.method === "POST") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    if (!PAYMENTS_ON) return json({ error: PAYMENTS_OFF }, 503);
    if (!(await allow("paid:" + u.id, 10, 3600))) return json({ error: "Please wait a bit." }, 429);
    const o = await db.prepare("SELECT id, status, price, plan, package, paid_total FROM orders WHERE id = ? AND user_id = ?").bind(clip(body.id, 20), u.id).first();
    if (!o || !["awaiting deposit", "awaiting payment"].includes(o.status)) return json({ error: "Nothing to pay right now." }, 400);
    await db.prepare("UPDATE orders SET claimed = ?, updated_at = ? WHERE id = ?").bind(o.status, new Date().toISOString(), o.id).run();
    const week = o.status === "awaiting payment" && paysWeekly(o), what = o.status === "awaiting deposit" ? "the $5 request fee" : week ? billFor(o).label : "the rest of the price";
    await mail(env, env.OWNER_EMAIL, `${o.id}: ${u.name} paid ${what}`, `${u.name} (${u.email}) says they paid ${what} for ${o.id}.\n\nCheck your payments, then update the order: ${SITE}/admin.html\n${o.status === "awaiting deposit" ? '(Set it to "building" and start making it.)' : week ? '(Weekly plan: they already have their website. Set it to "complete" once the full price is paid.)' : '(Set it to "complete".)'}`);
    return json({ ok: true });
  }
  // The live preview of a website being built (HTML the owner pasted on the admin page).
  // Only its customer can open it, and it runs sandboxed so it can't touch their account.
  if (path.startsWith("/api/preview/")) {
    // /api/preview/<order>/<key>/<file>
    const parts = path.slice(13).split("/"), oid = clip(parts[0], 20), key = parts[1] || "";
    if (!key || !(await sameText(key, await previewKey(env, oid)))) return new Response("This preview link isn't valid.", { status: 404 });
    const rest = oid + (parts.length > 2 ? "/" + parts.slice(2).join("/") : ""), slash = parts.length > 2 ? oid.length : -1;
    const o = await db.prepare("SELECT preview_html, github FROM orders WHERE id = ?").bind(oid).first();
    const safe = { "cache-control": "no-store", "content-security-policy": "sandbox allow-scripts allow-forms allow-popups allow-modals", "x-robots-tag": "noindex" };
    if (o && o.github) {
      if (slash < 0) return new Response(null, { status: 302, headers: { location: "/api/preview/" + oid + "/" + key + "/" } });
      let file = decodeURIComponent(rest.slice(slash + 1)).replace(/^\/+/, "");
      if (file.split("/").includes("..")) return new Response("Not found", { status: 404 });
      if (!file || file.endsWith("/")) file += "index.html";
      let r = await ghFile(env, o.github, file);
      if (!r && !/\.[a-z0-9]+$/i.test(file)) { file += "/index.html"; r = await ghFile(env, o.github, file); }
      if (!r) return new Response("This page isn't built yet.", { status: 404, headers: safe });
      const ext = (file.match(/\.([a-z0-9]+)$/i) || [])[1] || "html";
      return new Response(r.body, { headers: { "content-type": TYPES[ext.toLowerCase()] || "application/octet-stream", ...safe } });
    }
    if (!o || !o.preview_html) return new Response("No preview yet.", { status: 404 });
    return new Response(o.preview_html, { headers: { "content-type": "text/html; charset=utf-8", ...safe } });
  }
  // The finished website as a ZIP (canHaveZip: weekly plans from the day it's finished, one payment once it's paid).
  if (path.startsWith("/api/zip/")) {
    const u = await currentUser(env, req); if (!u) return new Response("Please log in.", { status: 401 });
    const o = await db.prepare("SELECT id, github, zip_url, zip_saved_at, zip_mailed, plan, status, kind FROM orders WHERE id = ? AND user_id = ?").bind(clip(path.slice(9), 20), u.id).first();
    if (!canHaveZip(o) || (!o.github && !o.zip_url && !o.zip_saved_at)) return new Response("Your website isn't ready to download yet.", { status: 404 });
    let bytes = o.zip_saved_at ? await loadZip(db, o.id) : null;
    if (!bytes) { const got = await saveZip(env, db, o); bytes = got && got.bytes; }
    if (!bytes) return new Response("Couldn't get your website right now. Try again in a minute.", { status: 502 });
    return new Response(bytes, { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${zipName(o)}"`, "content-length": String(bytes.length), "cache-control": "no-store" } });
  }
  // Messages on an order: the customer and the owner talk about the website (changes, questions).
  if (path === "/api/messages") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    const id = clip(body.id || new URL(req.url).searchParams.get("id"), 20);
    const o = await db.prepare("SELECT id, kind, status, msg_credits FROM orders WHERE id = ? AND user_id = ?").bind(id, u.id).first();
    if (!o) return json({ error: "We couldn't find that order." }, 404);
    const sent = async () => (await db.prepare("SELECT COUNT(*) AS n FROM messages WHERE order_id = ? AND sender = 'customer'").bind(id).first()).n || 0;
    if (req.method === "POST") {
      const text = clip(String(body.text || "").trim(), 2000);
      if (!text) return json({ error: "Type a message." }, 400);
      if ((o.msg_credits ?? FREE_MSGS) <= 0) return json({ error: outOfMsgs(), needMessages: true, payments: PAYMENTS_ON }, 402);
      if (!(await allow("msg:" + u.id, 20, 3600))) return json({ error: "You've sent a lot of messages. Please wait a bit." }, 429);
      // Use up one message first (only if one is left), then save it: two sends at once can't go past zero.
      const used = await db.prepare("UPDATE orders SET msg_credits = COALESCE(msg_credits, ?) - 1 WHERE id = ? AND COALESCE(msg_credits, ?) > 0").bind(FREE_MSGS, id, FREE_MSGS).run();
      if (!used.meta || !used.meta.changes) return json({ error: outOfMsgs(), needMessages: true, payments: PAYMENTS_ON }, 402);
      await db.prepare("INSERT INTO messages (order_id, sender, text, at) VALUES (?, 'customer', ?, ?)").bind(id, text, new Date().toISOString()).run();
      await logAct(env, req, "message", u, id + " · " + text.slice(0, 120));
      await mail(env, env.OWNER_EMAIL, `New message on ${id} from ${u.name}`, `${u.name} (${u.email}) wrote about ${o.kind || id}:\n\n${text}\n\nReply on the admin page: ${SITE}/admin.html`);
    }
    const r = await db.prepare("SELECT sender, text, at FROM messages WHERE order_id = ? ORDER BY id LIMIT 300").bind(id).all();
    const left = (await db.prepare("SELECT msg_credits FROM orders WHERE id = ?").bind(id).first()).msg_credits ?? FREE_MSGS;
    return json({ messages: r.results || [], sent: await sent(), left, block: MSG_BLOCK, price: PAYMENTS_ON ? MSG_PRICE : 0, payments: PAYMENTS_ON });
  }
  // ---- Monitor: a finished website's health, and paid update requests ----
  if (path === "/api/monitor") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    const id = clip(body.id || new URL(req.url).searchParams.get("id"), 20);
    const o = await db.prepare("SELECT id, live_url FROM orders WHERE id = ? AND user_id = ?").bind(id, u.id).first();
    if (!o) return json({ error: "We couldn't find that website." }, 404);
    // Only the website we built: its address is set by the owner on the admin page.
    let check = null;
    if (o.live_url && (await allow("mon:" + u.id, 60, 3600))) {
      const t0 = Date.now();
      try {
        const r = await fetch(o.live_url, { redirect: "follow", headers: { "user-agent": "NebuluxSites-Monitor" }, signal: AbortSignal.timeout(10000) });
        const html = (await r.text()).slice(0, 200000);
        check = { up: r.ok, code: r.status, ms: Date.now() - t0, https: new URL(r.url).protocol === "https:", title: ((html.match(/<title[^>]*>([^<]*)/i) || [])[1] || "").trim().slice(0, 120), size: html.length };
      } catch { check = { up: false, code: 0, ms: Date.now() - t0, https: o.live_url.startsWith("https:") }; }
    }
    const ups = await db.prepare("SELECT id, text, status, price, at FROM upgrades WHERE order_id = ? ORDER BY id DESC LIMIT 50").bind(id).all();
    return json({ live_url: o.live_url, check, at: new Date().toISOString(), upgrades: ups.results || [] });
  }
  if (path === "/api/upgrade" && req.method === "POST") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    const o = await db.prepare("SELECT id, kind FROM orders WHERE id = ? AND user_id = ? AND " + ZIP_SQL).bind(clip(body.id, 20), u.id).first();
    if (!o) return json({ error: "You can ask for updates once your website is finished." }, 400);
    const text = clip(String(body.text || "").trim(), 2000);
    if (text.length < 10) return json({ error: "Tell us what you'd like changed (a sentence or two)." }, 400);
    if (!(await allow("upg:" + u.id, 10, 86400))) return json({ error: "You've sent a lot of requests today. Please wait a bit." }, 429);
    await db.prepare("INSERT INTO upgrades (order_id, user_id, text, at) VALUES (?, ?, ?, ?)").bind(o.id, u.id, text, new Date().toISOString()).run();
    await mail(env, env.OWNER_EMAIL, `Update request for ${o.id} from ${u.name}`, `${u.name} (${u.email}) wants an update to ${o.kind || o.id}:\n\n${text}\n\nSet a price on the admin page: ${SITE}/admin.html`);
    return json({ ok: true });
  }
  // ---- photos for the website (logo, products, the place, the team...) ----
  // The browser shrinks each photo first, so they fit in the database: up to 20 per website, 1.5 MB each.
  // Only the customer (and the owner, below) can see them, and they can't change once the website is finished.
  if (path === "/api/photos" || path === "/api/photos/add" || path === "/api/photos/remove" || path.startsWith("/api/photo/")) {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    if (path.startsWith("/api/photo/")) {
      const row = await db.prepare("SELECT type, data FROM photos WHERE id = ? AND user_id = ?").bind(Number(path.slice(11)) || 0, u.id).first();
      return row ? photoResponse(row) : new Response("Not found", { status: 404 });
    }
    const order = await db.prepare("SELECT id, status FROM orders WHERE id = ? AND user_id = ?").bind(clip(body.order || new URL(req.url).searchParams.get("order"), 20), u.id).first();
    if (!order) return json({ error: "Website not found." }, 404);
    if (path === "/api/photos") {
      const r = await db.prepare("SELECT id, size, at FROM photos WHERE order_id = ? AND user_id = ? ORDER BY id").bind(order.id, u.id).all();
      return json({ photos: r.results || [], max: PHOTO_MAX });
    }
    if (["complete", "cancelled"].includes(order.status)) return json({ error: "This website is finished, so its photos can't be changed." }, 400);
    if (path === "/api/photos/remove") {
      await db.prepare("DELETE FROM photos WHERE id = ? AND order_id = ? AND user_id = ?").bind(Number(body.id) || 0, order.id, u.id).run();
      return json({ ok: true });
    }
    if (!(await allow("photo:" + u.id, 80, 3600))) return json({ error: "Too many photos at once. Please wait a while." }, 429);
    const bytes = photoBytes(body.type, body.data);
    if (!bytes) return json({ error: "That file isn't a photo we can use. Send a JPG, PNG, WebP or GIF under 1.5 MB." }, 400);
    // The insert checks the count itself, so uploads at the same time can't go over the limit.
    const made = await db.prepare("INSERT INTO photos (order_id, user_id, type, data, size, at) SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM photos WHERE order_id = ?) < ?")
      .bind(order.id, u.id, body.type, bytes, bytes.length, new Date().toISOString(), order.id, PHOTO_MAX).run();
    if (!made.meta || !made.meta.changes) return json({ error: `You can add up to ${PHOTO_MAX} photos. Remove one to add another.` }, 400);
    return json({ ok: true, id: made.meta.last_row_id });
  }
  if (path === "/api/listings") {
    const r = await db.prepare("SELECT id, title, blurb, price, image, demo, includes FROM listings WHERE active = 1 ORDER BY sort, created_at").all();
    return json({ listings: r.results || [], extras: READY_EXTRAS });
  }
  if (path === "/api/ready/request" && req.method === "POST") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first.", login: true }, 401);
    if (!(await allow("order:" + u.id, 10, 3600))) return json({ error: "Too many requests at once. Please wait a while." }, 429);
    const l = await db.prepare("SELECT * FROM listings WHERE id = ? AND active = 1").bind(clip(body.id, 40)).first();
    if (!l) return json({ error: "That website isn't for sale anymore." }, 404);
    if (!(l.price > 0)) return json({ error: "This website's price isn't set yet. Please check back soon." }, 400);
    const extras = [...new Set(Array.isArray(body.extras) ? body.extras : [])].filter((x) => READY_EXTRAS[x]);
    const newName = clip(String(body.name || "").trim(), 60);
    if (extras.includes("rename") && !newName) return json({ error: "Type the new name you want on the website." }, 400);
    const total = l.price + extras.reduce((n, x) => n + READY_EXTRAS[x].price, 0);
    const id = "NS-" + randomHex(4).toUpperCase(), now = new Date().toISOString();
    const details = `Wants to buy the ready-made website "${l.title}" ($${l.price}).` + (extras.length ? `\nExtras: ${extras.map((x) => READY_EXTRAS[x].name + " (+$" + READY_EXTRAS[x].price + ")").join(", ")}.` : "") + (extras.includes("rename") ? `\nNew name: ${newName}` : "");
    const note = clip(String(body.note || "").trim(), 1000);
    // Same rule as other requests: one website in the works at a time (checked by the insert itself).
    const made = await db.prepare("INSERT INTO orders (id, user_id, email, name, package, price, kind, details, pages, deadline, links, status, pay_link, note, created_at, updated_at) SELECT ?, ?, ?, ?, 'readymade', ?, ?, ?, '', '', ?, 'in review', '', '', ?, ? WHERE NOT EXISTS (SELECT 1 FROM orders WHERE user_id = ? AND status NOT IN ('complete', 'cancelled'))")
      .bind(id, u.id, u.email, u.name, total, clip("Ready-made: " + l.title, 80), details, l.demo || "", now, now, u.id).run();
    if (!made.meta || !made.meta.changes) return json({ error: "You already have a website in the works. You can request another one when it's finished and paid." }, 400);
    if (note) await db.prepare("UPDATE orders SET wish = ? WHERE id = ?").bind(note, id).run();
    await logAct(env, req, "request", u, `${id} · Ready-made: ${l.title} · $${total}`);
    await mail(env, env.OWNER_EMAIL, `New request ${id}: ready-made ${l.title}`, `${u.name} (${u.email}) wants to buy the ready-made website "${l.title}" for $${total} total.\n\n${details}${note ? "\n\nThey said: " + note : ""}\n\nAccept it on the admin page: ${SITE}/admin.html (press Accept).`);
    return json({ ok: true, id });
  }
  // Custom plan: the customer accepts the owner's price (then pays the $5 starting fee) or says no thanks (nothing owed).
  if (path === "/api/order/approve" && req.method === "POST") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    const id = clip(body.id, 20), yes = body.accept === true;
    const cur = await db.prepare("SELECT price, first_off FROM orders WHERE id = ? AND user_id = ? AND status = 'awaiting approval'").bind(id, u.id).first();
    if (!cur) return json({ error: "That price isn't waiting for an answer anymore." }, 400);
    const plan = yes ? String(body.plan || "") : "";
    if (yes && !PAY_PLANS[plan]) return json({ error: "Pick how you want to pay: one time, 3 weeks or 5 weeks." }, 400);
    if (yes && !planTotals(cur.price, cur.first_off)[plan]) return json({ error: "That plan isn't open for this price. Pick one of the plans shown." }, 400);
    const total = yes ? planTotals(cur.price, cur.first_off)[plan].total : cur.price;
    const need = yes && /^\d{4}-\d{2}-\d{2}$/.test(String(body.deadline || "")) ? String(body.deadline) : "";
    // the price only changes here, once, from the owner's price to the chosen plan's total
    const done = await db.prepare("UPDATE orders SET status = ?, plan = ?, price = ?, deadline = CASE WHEN ? != '' THEN ? ELSE deadline END, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'awaiting approval' AND price = ?").bind(yes ? "awaiting deposit" : "cancelled", plan, total, need, need, new Date().toISOString(), id, u.id, cur.price).run();
    if (!done.meta || !done.meta.changes) return json({ error: "That price isn't waiting for an answer anymore." }, 400);
    const o = { price: total }, pp = PAY_PLANS[plan], how = !yes ? "" : pp.weeks > 1 ? ` over ${pp.weeks} weeks: $5 to start, then ${payWords(weeklyPays(total, pp.weeks))} once it's finished` : " in one payment";
    if (env.AIDB) await env.AIDB.prepare(yes ? "UPDATE site_orders SET status = 'awaiting deposit' WHERE id = ?" : "DELETE FROM site_orders WHERE id = ?").bind(id).run().catch(() => {});
    await logAct(env, req, yes ? "price accepted" : "price declined", u, `${id} · $${o ? o.price : 0}`);
    await mail(env, env.OWNER_EMAIL, `${u.name} ${yes ? "accepted" : "said no to"} the price for ${id}`, yes ? `${u.name} (${u.email}) accepted $${o.price} for ${id}, paying${how} (${yes ? pp.priority.toLowerCase() : ""}). ${PAYMENTS_ON ? "They've been asked for the $5 starting fee; you can start once it's paid." : "Payments are off, so they haven't been asked for the $5 starting fee."}` : `${u.name} (${u.email}) didn't accept the price of $${o ? o.price : 0} for ${id}. The request was closed and nothing was charged.`).catch(() => {});
    if (yes) await mail(env, u.email, PAYMENTS_ON ? "Thanks! Pay $5 and we start building" : "Thanks for accepting your price", `Hi ${u.name || "there"},\n\nThanks for accepting your price of $${o.price}, paid${how}.${pp.weeks > 1 ? " You get your website as soon as it's finished, and the weekly payments go on until the full price is paid." : ""} We start building once your $5 starting fee is paid (it comes off the price).\n\n${payPart(id, "You can pay it on the Billing page.")}\n\nNebulux Sites`).catch(() => {});
    return json({ ok: true, status: yes ? "awaiting deposit" : "cancelled" });
  }
  if (path === "/api/order/remove" && req.method === "POST") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    // Finished websites are never deleted: they move to Downloads, where the ZIP stays for good.
    await db.prepare("DELETE FROM orders WHERE id = ? AND user_id = ? AND status = 'cancelled'").bind(clip(body.id, 20), u.id).run();
    await db.prepare("DELETE FROM photos WHERE order_id = ? AND user_id = ? AND NOT EXISTS (SELECT 1 FROM orders WHERE id = ?)").bind(clip(body.id, 20), u.id, clip(body.id, 20)).run();
    await db.prepare("UPDATE orders SET user_hidden = 1 WHERE id = ? AND user_id = ? AND status = 'complete'").bind(clip(body.id, 20), u.id).run();
    return json({ ok: true });
  }
  if (path === "/api/orders") {
    const u = await currentUser(env, req); if (!u) return json({ error: "Please log in first." }, 401);
    const r = await db.prepare("SELECT (SELECT COUNT(*) FROM messages m WHERE m.order_id = orders.id AND m.sender != 'customer') AS team_msgs, (SELECT COUNT(*) FROM photos p WHERE p.order_id = orders.id) AS photos, id, package, plan, first_off, price, kind, details, pages, deadline, status, claimed, paid_total, addons, wish, pay_link, note, progress, preview_url, (length(preview_html) > 0 OR length(github) > 0) AS has_preview, CASE WHEN NOT " + ZIP_SQL + " THEN '' WHEN zip_saved_at > 0 OR zip_url != '' OR github != '' THEN '/api/zip/' || id ELSE '' END AS zip_url, updates, created_at, updated_at FROM orders WHERE user_id = ? AND user_hidden = 0 ORDER BY created_at DESC").bind(u.id).all();
    const orders = r.results || [];
    const deal = await firstDeal(db, u.id), first = deal.ok;
    for (const o of orders) { if (o.has_preview) o.preview_key = await previewKey(env, o.id); o.stage = stageOf(o); o.due_now = billFor(o).amount; if (o.status === "awaiting approval") o.plans = planTotals(o.price, o.first_off); }
    // Every website they got, even ones removed from the dashboard: the ZIP stays downloadable until they delete their account.
    const dl = await db.prepare("SELECT id, kind, zip_size, zip_saved_at, updated_at FROM orders WHERE user_id = ? AND " + ZIP_SQL + " AND (zip_saved_at > 0 OR zip_url != '' OR github != '') ORDER BY updated_at DESC").bind(u.id).all();
    const downloads = (dl.results || []).map((d) => ({ id: d.id, kind: d.kind, size: d.zip_size || 0, url: "/api/zip/" + d.id }));
    return json({ orders, downloads, first, firstEnds: deal.ends, firstOff: FIRST_OFF, stages: STAGES, payments: PAYMENTS_ON });
  }

  // ---- admin (the owner, with the ADMIN_KEY secret) ----
  if (path.startsWith("/api/admin/")) {
    if (!env.ADMIN_KEY) return json({ error: "Set the ADMIN_KEY secret on the Worker first." }, 503);
    if (!(await allow("admin:" + ip, 60, 600))) return json({ error: "Too many tries." }, 429);
    if (!(await sameText(req.headers.get("x-admin-key") || "", env.ADMIN_KEY))) return json({ error: "Wrong admin key." }, 403);
    if (path === "/api/admin/orders") { const r = await db.prepare("SELECT *, (SELECT sender FROM messages m WHERE m.order_id = orders.id ORDER BY m.id DESC LIMIT 1) AS last_sender, (SELECT COUNT(*) FROM photos p WHERE p.order_id = orders.id) AS photos FROM orders WHERE status != 'cancelled' AND admin_hidden = 0 ORDER BY (status NOT IN ('complete', 'cancelled')) DESC, CASE plan WHEN 'onetime' THEN 0 WHEN 'weeks3' THEN 1 WHEN 'weeks5' THEN 2 ELSE 3 END, created_at DESC LIMIT 500").all(); return json({ orders: r.results || [], statuses: STATUSES }); }
    // The Nebulux AI owner link checks its password against this same key.
    if (path === "/api/admin/check") return json({ ok: true });
    if (path === "/api/admin/visits") return json(await hitStats(db));
    if (path === "/api/admin/feedback") {
      if (req.method === "POST") await db.prepare("DELETE FROM feedback WHERE id = ?").bind(+body.id || 0).run();
      const r = await db.prepare("SELECT id, kind, text, email, name, page, at FROM feedback ORDER BY id DESC LIMIT 200").all();
      return json({ feedback: r.results || [] });
    }
    if (path === "/api/admin/listings") {
      if (req.method === "POST") {
        const id = clip(String(body.id || "").toLowerCase().replace(/[^a-z0-9-]+/g, "-"), 40).replace(/^-+|-+$/g, "");
        if (body.action === "delete") await db.prepare("DELETE FROM listings WHERE id = ?").bind(id).run();
        else if (body.action === "save") {
          if (!id || !String(body.title || "").trim()) return json({ error: "Give it a name." }, 400);
          const price = Math.max(0, Math.min(100000, Math.round(Number(body.price) || 0)));
          const okUrl = (v) => { v = clip(String(v || "").trim(), 400); return !v || v.startsWith("/") || /^https:\/\//.test(v) ? v : ""; };
          await db.prepare("INSERT INTO listings (id, title, blurb, price, image, demo, active, sort, created_at, includes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, blurb = excluded.blurb, price = excluded.price, image = excluded.image, demo = excluded.demo, active = excluded.active, sort = excluded.sort, includes = excluded.includes")
            .bind(id, clip(body.title, 80).trim(), clip(body.blurb, 600).trim(), price, okUrl(body.image), okUrl(body.demo), body.active === false ? 0 : 1, Math.round(Number(body.sort) || 0), new Date().toISOString(), clip(String(body.includes || "").split("\n").map((x) => x.trim()).filter(Boolean).slice(0, 20).join("\n"), 2000)).run();
        }
      }
      const r = await db.prepare("SELECT * FROM listings ORDER BY sort, created_at").all();
      return json({ listings: r.results || [] });
    }
    if (path === "/api/admin/activity") {
      const day = new Date(Date.now() - 86400000).toISOString(), week = new Date(Date.now() - 7 * 86400000).toISOString();
      const [ev, people, st] = await db.batch([
        db.prepare("SELECT id, at, kind, user_id, email, name, place, device, extra FROM activity ORDER BY id DESC LIMIT 400"),
        db.prepare("SELECT u.id, u.email, u.name, u.created_at, u.verified, (SELECT MAX(at) FROM activity a WHERE a.user_id = u.id) AS last_seen, (SELECT place FROM activity a WHERE a.user_id = u.id ORDER BY id DESC LIMIT 1) AS place, (SELECT device FROM activity a WHERE a.user_id = u.id ORDER BY id DESC LIMIT 1) AS device, (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS orders, (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires > ?) AS signed_in FROM users u ORDER BY COALESCE(last_seen, u.created_at) DESC LIMIT 500").bind(Date.now()),
        db.prepare("SELECT (SELECT COUNT(*) FROM users WHERE verified = 1) AS accounts, (SELECT COUNT(*) FROM users WHERE verified = 1 AND created_at > ?) AS new_week, (SELECT COUNT(DISTINCT user_id) FROM activity WHERE kind = 'login' AND at > ?) AS logins_day, (SELECT COUNT(DISTINCT user_id) FROM sessions WHERE expires > ?) AS signed_in, (SELECT COUNT(*) FROM activity WHERE kind = 'failed' AND at > ?) AS failed_day").bind(week, day, Date.now(), day),
      ]);
      return json({ events: ev.results || [], people: people.results || [], stats: (st.results || [])[0] || {} });
    }
    if (path === "/api/admin/photos") {
      const r = await db.prepare("SELECT id, type, size, at FROM photos WHERE order_id = ? ORDER BY id").bind(clip(new URL(req.url).searchParams.get("order"), 20)).all();
      return json({ photos: r.results || [] });
    }
    if (path.startsWith("/api/admin/photo/")) {
      const row = await db.prepare("SELECT type, data FROM photos WHERE id = ?").bind(Number(path.slice(17)) || 0).first();
      return row ? photoResponse(row) : new Response("Not found", { status: 404 });
    }
    if (path === "/api/admin/reviews") {
      if (req.method === "POST" && body.action === "approve") await db.prepare("UPDATE reviews SET approved = 1 - approved WHERE order_id = ?").bind(clip(body.id, 20)).run();
      if (req.method === "POST" && body.action === "delete") await db.prepare("DELETE FROM reviews WHERE order_id = ?").bind(clip(body.id, 20)).run();
      const r = await db.prepare("SELECT * FROM reviews ORDER BY at DESC LIMIT 200").all();
      return json({ reviews: r.results || [] });
    }
    if (path === "/api/admin/upgrades") {
      if (req.method === "POST") {
        const id = +body.id, row = await db.prepare("SELECT u.*, o.email, o.name, o.kind FROM upgrades u JOIN orders o ON o.id = u.order_id WHERE u.id = ?").bind(id).first();
        if (!row) return json({ error: "Not found." }, 404);
        if (body.action === "quote") {
          const price = Math.round(+body.price);
          if (!(price >= 0 && price <= 10000)) return json({ error: "Type a price." }, 400);
          const status = price === 0 ? "paid" : "quoted";
          await db.prepare("UPDATE upgrades SET price = ?, status = ? WHERE id = ?").bind(price, status, id).run();
          await mail(env, row.email, price ? "Your update request: price" : "Your update request is free!", `Hi ${row.name || "there"},\n\nAbout your request: "${row.text.slice(0, 300)}"\n\n${price ? `It costs $${price}. Pay here and we'll get started: ${SITE}/billing.html?id=${encodeURIComponent(row.order_id)}&buy=upd${id}` : "We'll do it for free. We're starting now!"}\n\nNebulux Sites`);
        }
        if (body.action === "decline") await db.prepare("UPDATE upgrades SET status = 'declined' WHERE id = ?").bind(id).run();
        if (body.action === "done") {
          await db.prepare("UPDATE upgrades SET status = 'done' WHERE id = ?").bind(id).run();
          await mail(env, row.email, "Your website update is done!", `Hi ${row.name || "there"},\n\nWe finished your update: "${row.text.slice(0, 300)}"\n\nDownload the new version from your account page: ${SITE}/account.html\n\nNebulux Sites`);
        }
      }
      const r = await db.prepare("SELECT u.*, o.name, o.kind FROM upgrades u JOIN orders o ON o.id = u.order_id WHERE u.status IN ('asked', 'quoted', 'paid') ORDER BY u.id DESC LIMIT 100").all();
      return json({ upgrades: r.results || [] });
    }
    if (path === "/api/admin/give-messages" && req.method === "POST") {
      const give = [1, MSG_BLOCK].includes(+body.n) ? +body.n : MSG_BLOCK;
      await db.prepare("UPDATE orders SET msg_credits = COALESCE(msg_credits, 0) + ? WHERE id = ?").bind(give, clip(body.id, 20)).run();
      return json({ ok: true });
    }
    if (path === "/api/admin/messages") {
      const id = clip(body.id || new URL(req.url).searchParams.get("id"), 20);
      if (req.method === "POST" && String(body.text || "").trim()) {
        const text = clip(String(body.text).trim(), 2000);
        await db.prepare("INSERT INTO messages (order_id, sender, text, at) VALUES (?, 'owner', ?, ?)").bind(id, text, new Date().toISOString()).run();
        // When the owner writes (like a question), the customer gets one free message to answer.
        await db.prepare("UPDATE orders SET msg_credits = COALESCE(msg_credits, 0) + 1 WHERE id = ?").bind(id).run();
        const o = await db.prepare("SELECT email, name, kind FROM orders WHERE id = ?").bind(id).first();
        if (o) await mail(env, o.email, `New message about your website`, `Hi ${o.name || "there"},\n\nWe sent you a message about ${o.kind || id}:\n\n${text}\n\nReply on your account page: ${SITE}/account.html`);
      }
      const r = await db.prepare("SELECT sender, text, at FROM messages WHERE order_id = ? ORDER BY id LIMIT 300").bind(id).all();
      return json({ messages: r.results || [] });
    }
    if (path === "/api/admin/zip" && req.method === "POST") {
      const r = await deliverZip(env, db, clip(body.id, 20), { intro: "Here's the newest copy of your website.", subject: "Your website's ZIP file", fresh: true });
      return json(r, r.ok ? 200 : 400);
    }
    if (path === "/api/admin/archive" && req.method === "POST") {
      const id = clip(body.id, 20);
      const o = await db.prepare("SELECT status, user_hidden FROM orders WHERE id = ?").bind(id).first();
      if (!o || o.status !== "complete") return json({ error: "Only finished (complete) websites can be removed." }, 400);
      // Only hidden from this list: the customer can always download it again (it's never deleted).
      await db.prepare("UPDATE orders SET admin_hidden = 1 WHERE id = ?").bind(id).run();
      if (env.AIDB) await env.AIDB.prepare("DELETE FROM site_orders WHERE id = ?").bind(id).run().catch(() => {});
      return json({ ok: true });
    }
    if (path === "/api/admin/waitlist") { const r = await db.prepare("SELECT email, created_at FROM waitlist ORDER BY created_at DESC LIMIT 5000").all(); return json({ people: r.results || [] }); }
    if (path === "/api/admin/promos") {
      if (req.method === "POST" && body.action === "create") {
        const code = String(body.code || "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 24);
        const pct = Math.round(+body.percent);
        if (code.length < 3) return json({ error: "Codes need at least 3 letters or numbers." }, 400);
        if (!(pct >= 1 && pct <= 100)) return json({ error: "The discount has to be 1% to 100%." }, 400);
        const days = Math.max(0, Math.min(3650, Math.round(+body.days || 0)));
        await db.prepare("INSERT OR REPLACE INTO promos (code, percent, uses, max_uses, expires, active, created_at) VALUES (?, ?, 0, ?, ?, 1, ?)")
          .bind(code, pct, Math.max(0, Math.round(+body.max_uses || 0)), days ? Date.now() + days * 86400000 : 0, new Date().toISOString()).run();
      }
      if (req.method === "POST" && body.action === "toggle") await db.prepare("UPDATE promos SET active = 1 - active WHERE code = ?").bind(clip(body.code, 24)).run();
      if (req.method === "POST" && body.action === "delete") await db.prepare("DELETE FROM promos WHERE code = ?").bind(clip(body.code, 24)).run();
      const r = await db.prepare("SELECT * FROM promos ORDER BY created_at DESC LIMIT 200").all();
      return json({ promos: r.results || [] });
    }
    if (path === "/api/admin/order" && req.method === "POST") {
      let status = STATUSES.includes(body.status) ? body.status : null;
      // Once a customer has paid anything, the order can't be cancelled.
      if (status === "cancelled") { const p = await db.prepare("SELECT paid_total FROM orders WHERE id = ?").bind(clip(body.id, 20)).first(); if (p && (p.paid_total || 0) > 0) return json({ error: "This customer already paid, so the order can't be cancelled." }, 400); }
      if (status === "awaiting payment" || status === "complete") {
        const cur = await db.prepare("SELECT github, zip_url FROM orders WHERE id = ?").bind(clip(body.id, 20)).first();
        const hasZip = (cur && (cur.github || cur.zip_url)) || ghRepo(body.github || "") || /^https:\/\//.test(String(body.zip_url || "").trim());
        if (!hasZip) return json({ error: "Connect the website's GitHub repo (or add a ZIP link) first, so the customer can download it." }, 400);
      }
      // Finished with nothing left to pay (like a 100% promo code): there's no payment to wait for.
      if (status === "awaiting payment") {
        const c = await db.prepare("SELECT price, paid_total, promo FROM orders WHERE id = ?").bind(clip(body.id, 20)).first();
        const p = Number.isFinite(+body.price) && body.price !== "" && body.price != null ? Math.round(+body.price) : (c && c.price) || 0;
        if (c && (p > 0 || c.promo) && (c.paid_total || 0) >= p) status = "complete";
      }
      let quoted = 0;
      if (status === "awaiting deposit") {
        const c = await db.prepare("SELECT package, status, price FROM orders WHERE id = ?").bind(clip(body.id, 20)).first();
        if (c && c.package === "custom" && c.status === "in review") {
          quoted = Number.isFinite(+body.price) && body.price !== "" ? Math.round(+body.price) : c.price || 0;
          if (!(quoted >= DEPOSIT)) return json({ error: "This is a Custom request. Type its price in Price (under More) first, then press Accept. The customer sees the price and has to accept it before paying." }, 400);
        }
      }
      const link = String(body.pay_link || "").trim();
      if (link && !/^https:\/\//.test(link)) return json({ error: "A payment link has to start with https://" }, 400);
      const before = await db.prepare("SELECT github, zip_url, status, email, name FROM orders WHERE id = ?").bind(clip(body.id, 20)).first();
      if (typeof body.github === "string") {
        const repo = ghRepo(body.github);
        if (body.github.trim() && !repo) return json({ error: "Use the repo like owner/repo or its github.com link." }, 400);
        await db.prepare("UPDATE orders SET github = ? WHERE id = ?").bind(repo, clip(body.id, 20)).run();
      }
      if (typeof body.live_url === "string") {
        let lu = body.live_url.trim();
        if (lu && !/^https?:\/\//i.test(lu)) lu = "https://" + lu;
        try { if (lu) lu = new URL(lu).href; } catch { return json({ error: "That website address isn't valid." }, 400); }
        await db.prepare("UPDATE orders SET live_url = ? WHERE id = ?").bind(clip(lu, 300), clip(body.id, 20)).run();
      }
      const zip = String(body.zip_url || "").trim();
      if (zip && !/^https:\/\//.test(zip)) return json({ error: "The ZIP link has to start with https://" }, 400);
      if (zip) await db.prepare("UPDATE orders SET zip_url = ? WHERE id = ?").bind(clip(zip, 500), clip(body.id, 20)).run();
      // A paid-in-full order that was waiting for its ZIP: tell the customer it's ready now.
      if (before && before.status === "complete" && !before.github && !before.zip_url && (zip || ghRepo(body.github || ""))) await deliverZip(env, db, clip(body.id, 20), { intro: "Your ZIP file is ready." });
      const prev = String(body.preview_url || "").trim();
      if (prev && !/^https:\/\//.test(prev)) return json({ error: "A preview link has to start with https://" }, 400);
      const old = await db.prepare("SELECT note, updates, status, email, name, paid_total FROM orders WHERE id = ?").bind(clip(body.id, 20)).first();
      let ups = []; try { ups = JSON.parse(old?.updates || "[]"); } catch {}
      const note = clip(body.note, 1000);
      if (note && note !== old?.note) ups = [{ at: new Date().toISOString(), text: note }, ...ups].slice(0, 30);
      const pct = Math.max(0, Math.min(100, Math.round(+body.progress || 0)));
      await db.prepare("UPDATE orders SET status = COALESCE(?, status), pay_link = ?, note = ?, price = COALESCE(?, price), progress = ?, preview_url = ?, preview_html = COALESCE(?, preview_html), updates = ?, updated_at = ? WHERE id = ?")
        .bind(quoted ? "awaiting approval" : status, clip(link, 500), note, Number.isFinite(+body.price) && body.price !== "" ? Math.round(+body.price) : null, pct, clip(prev, 500), typeof body.preview_html === "string" ? clip(body.preview_html, 900000) : null, JSON.stringify(ups), new Date().toISOString(), clip(body.id, 20)).run();
      if (status && env.AIDB) await env.AIDB.prepare("UPDATE site_orders SET status = ? WHERE id = ?").bind(status, clip(body.id, 20)).run().catch(() => {});
      if (quoted && old) {
        await mail(env, old.email, "Your custom website price is ready", `Hi ${old.name || "there"},\n\nWe read your request and your price is $${quoted}, with everything you asked for and your add-ons included.\n\nOn your account page, pick how you want to pay: all at once (top priority), over 3 weeks or over 5 weeks (a little more, never more than $50 extra), and press Accept. On a weekly plan you get your website as soon as it's finished and go on paying each week until the full price is paid. ${PAYMENTS_ON ? "Then you pay the $5 starting fee (it comes off the price) and we start building right away." : "We start building once your $5 starting fee is paid (it comes off the price). " + NO_PAY_YET} If it's not for you, press No thanks and you owe nothing.\n\nSee it here: ${SITE}/account.html\n\nNebulux Sites`);
        if (env.AIDB) await env.AIDB.prepare("UPDATE site_orders SET status = 'awaiting approval', price = ? WHERE id = ?").bind(quoted, clip(body.id, 20)).run().catch(() => {});
        return json({ ok: true, sent: "price" });
      }
      if (status && old && status !== old.status) {
        await db.prepare("UPDATE orders SET claimed = '' WHERE id = ?").bind(clip(body.id, 20)).run();
        const hi = `Hi ${old.name || "there"},

`, see = `

See your order: ${SITE}/account.html

Nebulux Sites`;
        if (status === "awaiting deposit") await mail(env, old.email, "Your website request was accepted!", hi + "Good news: we accepted your website request! We start building once your $5 starting fee is paid (it comes off your price).\n\n" + payPart(clip(body.id, 20), "You can pay it on the Billing page.") + see);
        if (status === "cancelled" && old.status === "in review") await mail(env, old.email, "About your website request", hi + "Thanks for your request. Sorry, we can't take this one on right now, so we declined it. You weren't charged anything. You're welcome to send a different request any time." + see);
        if (status === "cancelled" && old.status !== "in review") await mail(env, old.email, "Your website order was cancelled", hi + "We're sorry, but we had to cancel your website order. If you paid anything, we'll refund it. Reply to this email if you have any questions." + see);
        if (status === "cancelled" && env.AIDB) await env.AIDB.prepare("DELETE FROM site_orders WHERE id = ?").bind(clip(body.id, 20)).run().catch(() => {});
        if (status === "building") await mail(env, old.email, "We started building your website", hi + (old.paid_total > 0 ? "We got your payment and started" : "We started") + " building your website. You can watch the progress and a live preview on your account page." + see);
        if (status === "awaiting payment") {
          const o = await db.prepare("SELECT * FROM orders WHERE id = ?").bind(clip(body.id, 20)).first();
          // A weekly plan: the website goes out now, and the weekly payments start.
          if (paysWeekly(o)) await deliverZip(env, db, o.id, { intro: "Your website is finished, and you can use it from today!", subject: "Your website is finished! Here it is", after: weeklyPart(o) });
          else await mail(env, old.email, "Your website is finished!", hi + "Your website is finished! Take a look at the preview on your account page. You get the ZIP file, on your dashboard and by email, as soon as the rest of the price is paid.\n\n" + payPart(o.id, "You can pay the rest on the Billing page.") + see);
        }
        if (status === "complete") {
          const r = await deliverZip(env, db, clip(body.id, 20), { intro: old.paid_total > 0 ? "We got your payment. Thank you! Your website is complete." : "Your website is complete.", subject: "Thank you! Your website is all yours" });
          // They already have the ZIP (a weekly plan): just say it's paid.
          if (r.already) await mail(env, old.email, "Your website is fully paid", hi + "Your website is fully paid. Thank you! It's all yours now, and its ZIP file stays on your dashboard, so you can download it again any time." + see);
        }
      }
      return json({ ok: true });
    }
  }
  return json({ error: "Not found" }, 404);
}

// ---- maintenance: the site is down for everyone except the owner ----
// Turned on by MAINTENANCE = "on" in wrangler.toml. The owner opens /owner, types the ADMIN_KEY once,
// and gets a cookie that lets them use the whole site for 30 days.
const ownerToken = (env) => sha("nebulux-sites-owner:" + (env.ADMIN_KEY || ""));
async function isOwner(env, req) { const c = cookie(req, "ns_owner"); return !!(c && env.ADMIN_KEY && (await sameText(c, await ownerToken(env)))); }
const page = (html, status = 200, headers = {}) => new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers } });
// The maintenance reel (public/nebulux-reel.mp4) at the top of the down page. Its first frame
// (public/nebulux-reel-poster.jpg, ~4 KB) shows at once; the 4.5 MB video only loads after the page has.
const REEL = "<div class='reel'><video id='reel' poster='/nebulux-reel-poster.jpg' loop playsinline preload='none'></video><button type='button' id='snd' class='snd' hidden>Tap for sound</button></div><style>.c:has(.reel)>img{display:none}.reel{position:relative;width:min(300px,70vw);aspect-ratio:9/16;margin:0 auto 22px;border-radius:24px;overflow:hidden;box-shadow:0 30px 80px -20px rgba(168,85,247,.6);border:1px solid rgba(255,255,255,.12);background:#000}.reel video{width:100%;height:100%;object-fit:cover;display:block}.snd{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);border:0;border-radius:999px;padding:10px 16px;font:700 14px Inter,system-ui,sans-serif;color:#fff;background:rgba(0,0,0,.6);backdrop-filter:blur(8px);cursor:pointer;white-space:nowrap}</style><script>(function(){var v=document.getElementById('reel'),b=document.getElementById('snd');if(!v)return;function on(){v.muted=false;v.play();b.hidden=true;}function start(){v.src='/nebulux-reel.mp4';v.muted=false;var p=v.play();if(p&&p.catch)p.catch(function(){v.muted=true;v.play();b.hidden=false;document.addEventListener('pointerdown',on,{once:true});});}b.onclick=on;if(document.readyState==='complete')start();else window.addEventListener('load',start,{once:true});})();</script>";
const SHELL = (body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name=\"google-site-verification\" content=\"--hdmxupSOcY25xPAc9z4ZwNedG1unltmo3XfTTkntU\" /><title>Nebulux Sites</title><link rel="icon" href="/logo.png"><style>
*{box-sizing:border-box;margin:0}body{min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(ellipse at top,#2a1b5c,#05040f 65%);color:#f5f3ff;font-family:Inter,system-ui,-apple-system,"Segoe UI",sans-serif;text-align:center}
.c{max-width:520px}img{width:84px;height:84px;border-radius:22px;box-shadow:0 20px 60px -10px rgba(160,100,255,.7)}h1{font-size:clamp(30px,6vw,44px);letter-spacing:-.03em;margin:24px 0 12px}p{color:#a9a3cf;font-size:18px;line-height:1.6}
form{margin-top:24px;display:flex;gap:8px}input{flex:1;font:inherit;font-size:16px;padding:13px 14px;border-radius:12px;border:1px solid rgba(255,255,255,.15);background:rgba(0,0,0,.35);color:#fff}button{border:0;border-radius:12px;padding:0 20px;font:inherit;font-weight:800;color:#fff;background:linear-gradient(100deg,#6b5bff,#d16cf5);cursor:pointer}.e{color:#ff8a80;margin-top:12px;font-size:15px}
</style></head><body><div class="c"><img src="/logo.png" alt="">${body}</div></body></html>`;
const DOWN = (msg = "", ok = false) => SHELL(REEL + `<h1>We'll be right back</h1><p>Sorry, Nebulux Sites is down for maintenance right now. We're making it even better. Please check back soon!</p>` +
  (ok ? `<p style="margin-top:24px;color:#86efac;font-weight:700">You're on the list! We'll email you when we're back.</p>`
      : `<p style="margin-top:26px;font-size:16px">Want to know when we're back? Leave your email.</p><form method="POST" action="/notify"><input type="email" name="email" placeholder="you@example.com" required maxlength="120"><button>Notify me</button></form>${msg ? '<p class="e">' + msg + "</p>" : ""}<p style="font-size:13px;margin-top:10px">We'll only use it to tell you when Nebulux Sites opens.</p>`) +
  // Never a dead end: a way to reach us and the legal page, even while the site is down.
  `<p style="font-size:14px;margin-top:22px">Questions? Email <a href="mailto:support@nebuluxai.com" style="color:#c4b5fd">support@nebuluxai.com</a> · <a href="/legal.html" style="color:#c4b5fd">Terms and privacy</a></p>`);
const OWNER = (err) => SHELL(`<h1>Owner sign-in</h1><p>Type your admin key to use the site while it's down.</p><form method="POST" action="/owner"><input type="password" name="key" placeholder="Admin key" autofocus required><button>Enter</button></form>${err ? '<p class="e">' + err + "</p>" : ""}`);

// ---- safety on every response ----
// No other website can show these pages in a frame (click-jacking), browsers only use HTTPS,
// never guess file types, don't tell other sites which page someone came from, and pages
// can't use the camera, microphone or location. Requests that change things (POST) must come
// from this site itself, so another website can't act as a signed-in customer.
const SAFE = {
  "x-frame-options": "SAMEORIGIN",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), usb=()",
  "cross-origin-opener-policy": "same-origin-allow-popups",
};
// Only our own scripts, Stripe and Google Fonts can run or load on our pages; nothing can frame them.
// One frame-src only: a browser uses the first copy of a directive and ignores the rest.
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self' https://nebuluxai.com https://api.stripe.com; frame-src 'self' https://krivianbakery.com https://js.stripe.com https://hooks.stripe.com https://*.workers.dev https://challenges.cloudflare.com; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'; upgrade-insecure-requests";
function secure(res) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(SAFE)) if (!r.headers.has(k)) r.headers.set(k, v);
  if (!r.headers.has("content-security-policy")) r.headers.set("content-security-policy", (r.headers.get("content-type") || "").includes("text/html") ? CSP : "frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'");
  return r;
}
function sameSite(req, url) {
  if (req.method === "GET" || req.method === "HEAD") return true;
  const o = req.headers.get("origin");
  if (o) return o === url.origin;
  const site = req.headers.get("sec-fetch-site");
  return !site || site === "same-origin" || site === "none";
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // Someone typed http://: send them to the secure address (only on the live workers.dev address, so local tests still work)
    if (url.protocol === "http:" && url.hostname.endsWith(".workers.dev")) { url.protocol = "https:"; return Response.redirect(url.toString(), 301); }
    // The admin API is called with its key from scripts too (and Nebulux AI's owner check).
    if (!url.pathname.startsWith("/api/admin/") && !sameSite(req, url)) return secure(json({ error: "This request has to come from Nebulux Sites itself." }, 403));
    return secure(await handle(req, env, url));
  },
};

// Search engines and link-preview bots read the public pages while the site is down for people, so it is in
// search and shared links show a card on launch day. Only the pages in the sitemap, the demo site and the files
// they load; never an account, admin or billing page, and nothing under /api/.
const CRAWLER = /googlebot|google-inspectiontool|googleother|storebot-google|adsbot-google|bingbot|duckduckbot|yahoo! slurp|yandexbot|baiduspider|applebot|facebookexternalhit|facebot|meta-externalagent|twitterbot|discordbot|slackbot|linkedinbot|whatsapp\/|telegrambot|pinterestbot|redditbot|embedly|iframely|skypeuripreview|mastodon|bluesky/i;
const CRAWL_OK = /^\/(|index\.html|examples(\.html)?|ready(\.html)?|legal(\.html)?|whats-new(\.html)?|demo\/[\w./-]*)$|^\/[\w-]+\.(css|js|png|jpg|webp|ico|svg)$/;
export const crawlerMayRead = (req, url) => (req.method === "GET" || req.method === "HEAD") && CRAWLER.test(req.headers.get("user-agent") || "") && CRAWL_OK.test(url.pathname) && !/^\/(account|admin|billing)\b/.test(url.pathname);
async function handle(req, env, url) {
  {
    if (env.MAINTENANCE === "on") {
      const p = url.pathname;
      if (p === "/notify" && req.method === "POST") {
        const ip = req.headers.get("cf-connecting-ip") || "unknown";
        if (!(await allow("notify:" + ip, 5, 3600))) return page(DOWN("Too many tries. Please try again later."), 429);
        const email = String((await req.formData().catch(() => null))?.get("email") || "").trim().toLowerCase().slice(0, 120);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return page(DOWN("That email doesn't look right."), 400);
        await ensure(env.DB);
        await env.DB.prepare("INSERT OR IGNORE INTO waitlist (email, created_at) VALUES (?, ?)").bind(email, new Date().toISOString()).run();
        return page(DOWN("", true));
      }
      if (p === "/owner") {
        if (req.method === "POST") {
          const ip = req.headers.get("cf-connecting-ip") || "unknown";
          if (!(await allow("owner:" + ip, 10, 900))) return page(OWNER("Too many tries. Wait 15 minutes."), 429);
          const key = (await req.formData().catch(() => null))?.get("key") || "";
          if (!env.ADMIN_KEY || !(await sameText(String(key), env.ADMIN_KEY))) return page(OWNER("That key isn't right."), 403);
          return new Response(null, { status: 302, headers: { location: "/", "set-cookie": setCookie("ns_owner", await ownerToken(env), 30) } });
        }
        return page(OWNER(""));
      }
      // the down page needs its logo; the admin API is still protected by its own key
      // (the legal page stays readable, so the maintenance page's link to it works)
      const open = p === "/sitemap.xml" || p === "/robots.txt" || p === "/.well-known/security.txt" || p === "/logo.png" || p === "/nebulux-reel.mp4" || p === "/nebulux-reel-poster.jpg" || p === "/legal.html" || p === "/legal" || p.startsWith("/api/admin/") || p.startsWith("/api/preview/"); // previews have their own private key
      if (!open && !crawlerMayRead(req, url) && !(await isOwner(env, req))) {
        if (p.startsWith("/api/")) return json({ error: "Nebulux Sites is down for maintenance. Please check back soon." }, 503);
        // Google checking site ownership (Search Console) needs a normal answer, not "down". Search crawlers
        // read the real public pages (crawlerMayRead above), never a 200 "noindex" down page.
        if (/Google-Site-Verification/i.test(req.headers.get("user-agent") || "")) return page(DOWN(), 200);
        return page(DOWN(), 503, { "retry-after": "3600" });
      }
    }
    if (url.pathname.startsWith("/api/")) {
      try { await ensure(env.DB); return await api(req, env, url.pathname); }
      catch (e) { return json({ error: e.status ? e.message : "Something went wrong. Please try again." }, e.status || 500); }
    }
    return env.ASSETS.fetch(req);
  }
}

