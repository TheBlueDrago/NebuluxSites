// Offline test of finished websites' ZIP files (src/worker.js, owner 2026-12-21): once a website is bought,
// its ZIP is saved, emailed to the customer and stays on their dashboard for good, even if the GitHub repo
// or ZIP link changes or goes away, or the website is removed from the dashboard. Weekly plans (owner
// 2026-12-23) get it the day the website is finished and go on paying. In-memory SQLite database
// with GitHub and email faked; nothing real is touched. Run: node scripts/test-zip.mjs
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import worker, { ZIP_PART, ZIP_MAIL_MAX, canHaveZip, paysWeekly, stageOf, setPaymentsForTests } from "../src/worker.js";

let failed = 0;
const assert = (c, m) => { if (!c) { failed++; console.error("FAIL", m); } else console.log("ok", m); };

function d1() {
  const sql = new DatabaseSync(":memory:");
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => { const r = sql.prepare(q).get(...args); return r === undefined ? null : { ...r }; },
    all: async () => ({ results: sql.prepare(q).all(...args).map((r) => ({ ...r })) }),
    run: async () => (/^\s*(select|pragma)/i.test(q) ? { results: sql.prepare(q).all(...args) } : { meta: { changes: sql.prepare(q).run(...args).changes } }),
  });
  // like D1, a batch is all or nothing
  return { prepare: (q) => stmt(q), batch: async (list) => { sql.exec("BEGIN"); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec("COMMIT"); return out; } catch (e) { sql.exec("ROLLBACK"); throw e; } }, raw: sql };
}
const db = d1();
const HOST = "https://nebuluxsites.thebluedragonstriker.workers.dev";
// A fake ZIP: "PK" then filler bytes (the worker only checks it starts like a ZIP).
const fakeZip = (n, seed = 1) => { const u = new Uint8Array(n); u[0] = 0x50; u[1] = 0x4b; for (let i = 2; i < n; i++) u[i] = (i * 31 + seed * 7) & 255; return u; };
const same = (a, b) => a && b && a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
let repo = { "ann/bakery": fakeZip(5000, 1) }, links = {}, githubDown = false, mails = [], hits = 0;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes("api.resend.com")) { mails.push(JSON.parse(init.body)); return new Response("{}"); }
  const gh = u.match(/^https:\/\/codeload\.github\.com\/([^/]+\/[^/]+)\/zip\/HEAD$/);
  if (gh) { hits++; if (githubDown || !repo[gh[1]]) return new Response("Not Found", { status: githubDown ? 500 : 404 }); return new Response(repo[gh[1]], { headers: { "content-length": String(repo[gh[1]].length) } }); }
  if (u in links) { hits++; return links[u] ? new Response(links[u]) : new Response("gone", { status: 404 }); }
  throw new Error("unexpected fetch " + u);
};
const env = { DB: db, RESEND_API_KEY: "test", OWNER_EMAIL: "owner@known.com", MAINTENANCE: "off", ADMIN_KEY: "k", ASSETS: { fetch: async () => new Response("asset") } };
const sha = (s) => createHash("sha256").update(s).digest("hex");
const req = (path, body, token, admin) => new Request(HOST + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin: HOST, ...(token ? { cookie: "ns_session=" + token } : {}), ...(admin ? { "x-admin-key": "k" } : {}) }, body: body ? JSON.stringify(body) : undefined });
const call = async (path, body, token = "ann-token") => { const r = await worker.fetch(req(path, body, token), env); return [r.status, await r.json().catch(() => ({}))]; };
const admin = async (path, body) => { const r = await worker.fetch(req(path, body, null, true), env); return [r.status, await r.json().catch(() => ({}))]; };
const download = async (id, token = "ann-token") => { const r = await worker.fetch(req("/api/zip/" + id, null, token), env); return { status: r.status, type: r.headers.get("content-type"), name: r.headers.get("content-disposition") || "", bytes: new Uint8Array(await r.arrayBuffer()) }; };
const attachment = (m) => (m && m.attachments && m.attachments[0] ? new Uint8Array(Buffer.from(m.attachments[0].content, "base64")) : null);
const row = (id) => db.raw.prepare("SELECT * FROM orders WHERE id = ?").get(id);
const parts = (id) => db.raw.prepare("SELECT COUNT(*) AS n FROM zips WHERE order_id = ?").get(id).n;

await call("/api/billing?id=x"); // makes the tables
for (const [id, email, name, token] of [["u1", "ann@known.com", "Ann", "ann-token"], ["u2", "bo@known.com", "Bo", "bo-token"]]) {
  db.raw.prepare("INSERT INTO users (id, email, name) VALUES (?, ?, ?)").run(id, email, name);
  db.raw.prepare("INSERT INTO sessions (token_hash, user_id, expires) VALUES (?, ?, ?)").run(sha(token), id, Date.now() + 3600e3);
}
const order = (id, status, extra = {}) => {
  db.raw.prepare("INSERT INTO orders (id, user_id, email, name, package, price, kind, status, paid_total, created_at, updated_at) VALUES (?, 'u1', 'ann@known.com', 'Ann', 'custom', 199, 'Bakery website', ?, 199, ?, ?)").run(id, status, new Date().toISOString(), new Date().toISOString());
  for (const [k, v] of Object.entries(extra)) db.raw.prepare(`UPDATE orders SET ${k} = ? WHERE id = ?`).run(v, id);
};

// ---- the owner marks a bought website complete: the ZIP is saved and emailed ----
order("NS1", "awaiting payment", { github: "ann/bakery" });
let [s, d] = await call("/api/zip/NS1".replace("/api/zip", "/api/orders"));
assert((await download("NS1")).status === 404, "before it's finished, there's nothing to download");
mails = [];
[s, d] = await admin("/api/admin/order", { id: "NS1", status: "complete" });
assert(s === 200 && row("NS1").zip_saved_at > 0 && row("NS1").zip_size === 5000 && parts("NS1") === 1, "marking it complete saves a copy of the ZIP");
let m = mails.find((x) => x.to[0] === "ann@known.com");
assert(m && /all yours/.test(m.subject) && same(attachment(m), repo["ann/bakery"]) && m.attachments[0].filename === "bakery-website-ns1.zip", "the customer gets one email with the ZIP attached");
assert(m && /stays on your dashboard, so you can download it again any time/.test(m.text) && m.text.includes(HOST + "/account.html") && mails.filter((x) => x.to[0] === "ann@known.com").length === 1, "the email says it stays on the dashboard, with the link (and no second email)");
assert(row("NS1").zip_mailed === 1, "it's marked as sent");

// ---- the dashboard: download it, as often as they like ----
let z = await download("NS1");
assert(z.status === 200 && z.type === "application/zip" && /bakery-website-ns1\.zip/.test(z.name) && same(z.bytes, repo["ann/bakery"]), "the dashboard's Download gives the ZIP");
[s, d] = await call("/api/orders");
assert(d.orders.find((o) => o.id === "NS1").zip_url === "/api/zip/NS1" && d.downloads.length === 1 && d.downloads[0].id === "NS1" && d.downloads[0].size === 5000, "the dashboard shows the download, and it's under Your downloads");
const before = hits;
githubDown = true; delete repo["ann/bakery"];
z = await download("NS1");
assert(z.status === 200 && same(z.bytes, attachment(m)) && hits === before, "it still downloads after the GitHub repo is gone (from the saved copy, GitHub isn't asked)");
githubDown = false;
assert((await download("NS1", "bo-token")).status === 404, "someone else can't download it");

// ---- removing it from the dashboard, or the owner archiving it, never deletes it ----
[s, d] = await call("/api/order/remove", { id: "NS1" });
[s, d] = await call("/api/orders");
assert(!d.orders.some((o) => o.id === "NS1") && d.downloads.some((x) => x.id === "NS1") && row("NS1"), "removed from the dashboard: it moves to Your downloads and isn't deleted");
[s, d] = await admin("/api/admin/archive", { id: "NS1" });
assert(s === 200 && row("NS1") && row("NS1").admin_hidden === 1 && parts("NS1") === 1, "the owner removing it from their list doesn't delete it either");
z = await download("NS1");
assert(z.status === 200 && same(z.bytes, attachment(m)), "and it can still be downloaded again");
[s, d] = await call("/api/orders");
assert(d.downloads.some((x) => x.id === "NS1"), "it's still under Your downloads");

// ---- a big website: saved in pieces, too big to attach, still downloads whole ----
const big = fakeZip(ZIP_MAIL_MAX + 1500000, 3);
repo["ann/big"] = big;
order("NS2", "awaiting payment", { github: "ann/big" });
mails = [];
[s, d] = await admin("/api/admin/order", { id: "NS2", status: "complete" });
assert(parts("NS2") === Math.ceil(big.length / ZIP_PART) && parts("NS2") > 1, "a big ZIP is saved in pieces");
m = mails.find((x) => x.to[0] === "ann@known.com");
assert(m && !m.attachments && /too big to attach/.test(m.text) && m.text.includes("/account.html"), "too big to attach: the email says to download it from the dashboard");
z = await download("NS2");
assert(z.status === 200 && same(z.bytes, big), "the big ZIP downloads whole and exactly the same");

// ---- the owner's own ZIP link instead of a repo ----
links["https://files.example/shop.zip"] = fakeZip(2000, 5);
order("NS3", "awaiting payment", { zip_url: "https://files.example/shop.zip" });
mails = [];
[s, d] = await admin("/api/admin/order", { id: "NS3", status: "complete" });
assert(same(attachment(mails.find((x) => x.to[0] === "ann@known.com")), links["https://files.example/shop.zip"]), "a ZIP link works the same: saved and attached");
links["https://files.example/shop.zip"] = null;
z = await download("NS3");
assert(z.status === 200 && z.bytes.length === 2000, "and it still downloads after the link stops working");

// ---- the owner sends a new copy after updating the website ----
repo["ann/bakery"] = fakeZip(7000, 9);
mails = [];
[s, d] = await admin("/api/admin/zip", { id: "NS1" });
assert(s === 200 && d.ok && d.attached && row("NS1").zip_size === 7000 && same(attachment(mails.find((x) => x.to[0] === "ann@known.com")), repo["ann/bakery"]), "Send ZIP again saves the new copy and emails it");
assert(same((await download("NS1")).bytes, repo["ann/bakery"]), "the dashboard gives the new copy");
githubDown = true; mails = [];
[s, d] = await admin("/api/admin/zip", { id: "NS1" });
assert(s === 400 && !d.ok && same((await download("NS1")).bytes, repo["ann/bakery"]), "if GitHub is down, the saved copy is kept (nothing is lost)");
assert(/still has the copy saved before/.test(d.error || "") && !mails.some((x) => x.to[0] === "ann@known.com"), "and the owner is told why, and the customer isn't sent the old copy again");
githubDown = false;

// ---- a link that isn't a ZIP file isn't saved or sent as one ----
links["https://files.example/page.zip"] = new TextEncoder().encode("<html>login page</html>");
order("NS4", "awaiting payment", { zip_url: "https://files.example/page.zip" });
mails = [];
[s, d] = await admin("/api/admin/order", { id: "NS4", status: "complete" });
m = mails.find((x) => x.to[0] === "ann@known.com");
assert(!row("NS4").zip_saved_at && row("NS4").zip_mailed === 0 && m && !m.attachments && mails.some((x) => x.to[0] === "owner@known.com"), "a link that isn't a ZIP: nothing saved, nothing attached, the owner is told");
links["https://files.example/page.zip"] = fakeZip(1000, 2);
[s, d] = await admin("/api/admin/zip", { id: "NS4" });
assert(d.ok && row("NS4").zip_saved_at > 0, "once the owner fixes it, Send ZIP again delivers it");

// ---- a repo added later to a paid order that was waiting for it ----
order("NS5", "complete");
repo["ann/late"] = fakeZip(3000, 4);
mails = [];
[s, d] = await admin("/api/admin/order", { id: "NS5", github: "ann/late" });
assert(same(attachment(mails.find((x) => x.to[0] === "ann@known.com")), repo["ann/late"]) && row("NS5").zip_saved_at > 0, "adding the repo later sends the ZIP right away");

// ---- a 3 or 5-week plan: the website goes out the day it's finished, and the weekly payments go on ----
{
  const weekly = (id, status, extra = {}) => order(id, status, { price: 300, paid_total: 5, plan: "weeks5", ...extra });
  assert(paysWeekly({ plan: "weeks3" }) && paysWeekly({ plan: "weeks5" }) && !paysWeekly({ plan: "onetime" }) && !paysWeekly({}) && !paysWeekly(null), "only the 3 and 5-week plans are paid weekly");
  assert(canHaveZip({ plan: "weeks3", status: "awaiting payment" }) && !canHaveZip({ plan: "weeks3", status: "building" }) && !canHaveZip({ plan: "onetime", status: "awaiting payment" }) && canHaveZip({ plan: "onetime", status: "complete" }) && !canHaveZip({ plan: "weeks3", status: "cancelled", zip_mailed: 1 }), "who gets the ZIP: weekly from the day it's finished, one payment once it's paid, a cancelled order never");
  assert(stageOf({ plan: "weeks5", status: "awaiting payment" }) === 4 && stageOf({ plan: "onetime", status: "awaiting payment" }) === 3, "a weekly plan's finished website counts as Delivered");
  repo["ann/week"] = fakeZip(4000, 6);
  weekly("NW1", "building", { github: "ann/week" });
  assert((await download("NW1")).status === 404, "weekly: nothing to download while it's being built");
  mails = [];
  [s, d] = await admin("/api/admin/order", { id: "NW1", status: "awaiting payment" });
  let mine = mails.filter((x) => x.to[0] === "ann@known.com"), wm = mine[0];
  assert(s === 200 && mine.length === 1 && /finished/.test(wm.subject) && same(attachment(wm), repo["ann/week"]), "weekly: when it's finished, the customer gets one email with the ZIP attached");
  assert(/one each week, until the full price of \$300 is paid/.test(wm.text) && /Payments are turned off for now, so there's nothing to pay yet/.test(wm.text) && !/billing\.html/.test(wm.text), "weekly, while payments are off: it says the payments go on until the price is paid, and doesn't link to a payment");
  assert(!/after (you|it's) (pay|paid)|pay the rest.*to get/i.test(wm.text), "weekly: the email never says the website is held until it's paid");
  z = await download("NW1");
  assert(z.status === 200 && same(z.bytes, repo["ann/week"]) && row("NW1").status === "awaiting payment", "weekly: it downloads from the dashboard before it's fully paid");
  [s, d] = await call("/api/orders");
  const o1 = d.orders.find((o) => o.id === "NW1");
  assert(o1.zip_url === "/api/zip/NW1" && o1.stage === 4 && o1.due_now === 59 && d.payments === false && d.downloads.some((x) => x.id === "NW1"), "weekly: the dashboard has the download, and only this week's $59 is due, not the whole rest");
  assert((await download("NW1", "bo-token")).status === 404, "weekly: someone else still can't download it");
  // they can't remove it from the dashboard (or delete the account) while it's still being paid for
  await call("/api/order/remove", { id: "NW1" });
  assert(row("NW1").user_hidden === 0, "weekly: it stays on the dashboard until it's paid");
  [s, d] = await call("/api/account/delete", { email: "ann@known.com" });
  assert(s === 400 && /\$295 is still left to pay/.test(d.error) && /support@nebuluxai\.com/.test(d.error), "weekly: the account can't be deleted while money is owed, and it says how much (" + d.error + ")");
  // update requests and reviews work from the day they have it
  [s, d] = await call("/api/upgrade", { id: "NW1", text: "Please change the opening hours on the home page." });
  assert(s === 200, "weekly: they can ask for updates from the day they have it");
  [s, d] = await call("/api/review", { id: "NW1", stars: 5, text: "Quick and friendly, thank you!" });
  assert(s === 200, "weekly: and review it");
  // the owner can send it again, and moving it back to building for a change never takes it away
  repo["ann/week"] = fakeZip(4100, 7); mails = [];
  [s, d] = await admin("/api/admin/zip", { id: "NW1" });
  assert(s === 200 && d.ok && row("NW1").zip_size === 4100, "weekly: Send ZIP again works before it's fully paid");
  await admin("/api/admin/order", { id: "NW1", status: "building" });
  assert((await download("NW1")).status === 200, "weekly: a website that was delivered stays downloadable while we change it");
  await admin("/api/admin/order", { id: "NW1", status: "awaiting payment" });
  // the last payment: it's complete, and the ZIP isn't emailed a second time
  db.raw.prepare("UPDATE orders SET paid_total = 300 WHERE id = 'NW1'").run(); mails = [];
  [s, d] = await admin("/api/admin/order", { id: "NW1", status: "complete" });
  mine = mails.filter((x) => x.to[0] === "ann@known.com");
  assert(mine.length === 1 && /fully paid/.test(mine[0].subject) && !mine[0].attachments, "weekly: once it's all paid they're told so, without a second ZIP email");
  // payments open: the email asks for this week's payment, with the Billing page
  setPaymentsForTests(true); mails = [];
  weekly("NW2", "building", { github: "ann/week", plan: "weeks3", price: 110 });
  await admin("/api/admin/order", { id: "NW2", status: "awaiting payment" });
  wm = mails.find((x) => x.to[0] === "ann@known.com");
  assert(/This week's payment is \$35, and \$70 is left after it/.test(wm.text) && wm.text.includes("/billing.html?id=NW2") && attachment(wm), "once payments open: the ZIP and this week's payment are in the same email");
  setPaymentsForTests(false);
  // one payment: finished isn't paid yet, so there's no ZIP, and the email says when it comes
  order("NO1", "building", { github: "ann/week", plan: "onetime", paid_total: 5 }); mails = [];
  await admin("/api/admin/order", { id: "NO1", status: "awaiting payment" });
  wm = mails.find((x) => x.to[0] === "ann@known.com");
  assert(!wm.attachments && /as soon as the rest of the price is paid/.test(wm.text) && !/billing\.html/.test(wm.text) && (await download("NO1")).status === 404, "one payment: the ZIP comes once the rest is paid (and no payment link while payments are off)");
  // a 100% promo code: nothing left to pay, so the finished website is sent
  db.raw.prepare("INSERT INTO promos (code, percent, uses, max_uses, expires, active, created_at) VALUES ('FREE100', 100, 0, 0, 0, 1, 'x')").run(); mails = [];
  [s, d] = await call("/api/promo", { id: "NO1", code: "free100" });
  wm = mails.find((x) => x.to[0] === "ann@known.com");
  assert(s === 200 && row("NO1").status === "complete" && wm && attachment(wm) && (await download("NO1")).status === 200, "a 100% promo code on a finished website completes it and sends the ZIP");
  assert(mails.some((x) => x.to[0] === "owner@known.com" && /FREE100/.test(x.subject)), "and the owner is told");
  // finished with nothing left to pay goes straight to complete
  order("NO2", "building", { github: "ann/week", plan: "onetime", price: 5, paid_total: 5 }); mails = [];
  await admin("/api/admin/order", { id: "NO2", status: "awaiting payment" });
  assert(row("NO2").status === "complete" && attachment(mails.find((x) => x.to[0] === "ann@known.com")), "finished with nothing left to pay: it's complete right away, with the ZIP");
  db.raw.prepare("UPDATE orders SET status = 'complete' WHERE id = 'NW2'").run();
}

// ---- the customer's own account deletion takes the saved ZIPs and everything about them with it ----
await call("/api/messages", { id: "NW1", text: "A private question" });
await call("/api/feedback", { kind: "bug", text: "Something about the page is off" });
db.raw.prepare("INSERT INTO payments (ppid, order_id, user_id, amount, kind, created_at) VALUES ('cs_1', 'NW1', 'u1', 5, 'deposit', 'x')").run();
[s, d] = await call("/api/account/delete", { email: "ann@known.com" });
assert(s === 200 && db.raw.prepare("SELECT COUNT(*) AS n FROM zips").get().n === 0 && !row("NS1"), "deleting their account deletes their orders and saved ZIPs");
{
  const left = {};
  for (const [t, q] of [["users", "id = 'u1'"], ["orders", "user_id = 'u1'"], ["messages", "1"], ["upgrades", "user_id = 'u1'"], ["reviews", "user_id = 'u1'"], ["feedback", "email = 'ann@known.com'"], ["sessions", "user_id = 'u1'"], ["activity", "user_id = 'u1' OR email = 'ann@known.com' OR name = 'Ann'"]]) {
    const n = db.raw.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${q}`).get().n; if (n) left[t] = n;
  }
  assert(Object.keys(left).length === 0, "and their messages, update requests, reviews, feedback and activity" + (Object.keys(left).length ? " " + JSON.stringify(left) : ""));
  assert(db.raw.prepare("SELECT COUNT(*) AS n FROM payments WHERE user_id = 'u1'").get().n === 1, "only what was paid is kept, for our records");
  assert(db.raw.prepare("SELECT COUNT(*) AS n FROM activity WHERE kind = 'deleted'").get().n === 1, "the owner's activity list says an account was deleted, not whose");
}

if (failed) { console.error(failed + " failed"); process.exit(1); }
console.log("\nall passed");
