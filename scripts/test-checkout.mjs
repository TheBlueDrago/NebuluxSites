// Offline test of Nebulux Sites' payments (src/worker.js): Stripe's checkout page, on an in-memory SQLite
// database with Stripe and email faked. Nothing real is touched. Run: node scripts/test-checkout.mjs
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import worker, { PAYMENTS_ON, PAYMENTS_OFF, setPaymentsForTests } from "../src/worker.js";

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
  return { prepare: (q) => stmt(q), batch: async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; }, raw: sql };
}
const db = d1();
const HOST = "https://nebuluxsites.thebluedragonstriker.workers.dev";
let sessions = {}, intents = {}, created = [], mails = [], stripeDown = false, stripeHits = 0;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes("api.resend.com")) { mails.push(JSON.parse(init.body)); return new Response("{}"); }
  if (u.startsWith("https://api.stripe.com/v1/")) {
    stripeHits++;
    if (stripeDown) return new Response('{"error":{"message":"nope"}}', { status: 500 });
    const p = u.slice("https://api.stripe.com/v1/".length);
    if (p === "checkout/sessions" && init.method === "POST") { const form = Object.fromEntries(new URLSearchParams(init.body)); created.push({ form, auth: init.headers.authorization }); return new Response(JSON.stringify({ id: "cs_test_new", url: "https://checkout.stripe.com/c/pay/cs_test_new" })); }
    if (p.startsWith("checkout/sessions/")) return new Response(JSON.stringify(sessions[p.split("/")[2]] || { error: {} }));
    if (p.startsWith("payment_intents/")) return new Response(JSON.stringify(intents[p.split("/")[1]] || { error: {} }));
  }
  throw new Error("unexpected fetch " + u);
};
const env = { DB: db, RESEND_API_KEY: "test", OWNER_EMAIL: "owner@known.com", STRIPE_SECRET_KEY: "sk_test_x", MAINTENANCE: "off", ADMIN_KEY: "k", ASSETS: { fetch: async () => new Response("asset") } };
const sha = (s) => createHash("sha256").update(s).digest("hex");
const call = async (path, body, token = "ann-token", e = env) => {
  const r = await worker.fetch(new Request(HOST + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin: HOST, ...(token ? { cookie: "ns_session=" + token } : {}) }, body: body ? JSON.stringify(body) : undefined }), e);
  return [r.status, await r.json().catch(() => ({}))];
};
await call("/api/billing?id=x"); // makes the tables
for (const [id, email, name, token] of [["u1", "ann@known.com", "Ann", "ann-token"], ["u2", "bo@known.com", "Bo", "bo-token"]]) {
  db.raw.prepare("INSERT INTO users (id, email, name) VALUES (?, ?, ?)").run(id, email, name);
  db.raw.prepare("INSERT INTO sessions (token_hash, user_id, expires) VALUES (?, ?, ?)").run(sha(token), id, Date.now() + 3600e3);
}
const order = (id, status, paid = 0, price = 199) => db.raw.prepare("INSERT INTO orders (id, user_id, email, name, package, price, kind, status, paid_total, created_at, updated_at) VALUES (?, 'u1', 'ann@known.com', 'Ann', 'once', ?, 'Shop', ?, ?, 'x', 'x')").run(id, price, status, paid);
const row = (id) => db.raw.prepare("SELECT * FROM orders WHERE id = ?").get(id);
const paidSession = (id, over = {}) => ({ id, status: "complete", payment_status: "paid", currency: "usd", amount_total: 500, client_reference_id: "u1", payment_intent: "pi_1", metadata: { order_id: "NS1", due: "deposit", user_id: "u1" }, ...over });

order("NS1", "awaiting deposit");
// ---- payments are OFF (owner 2026-12-21): even with the Stripe key set, nothing opens or is shown ----
db.raw.prepare("UPDATE orders SET pay_link = 'https://pay.example/abc' WHERE id = 'NS1'").run();
let [s, d] = await call("/api/billing?id=NS1");
assert(PAYMENTS_ON === false && s === 200 && d.payments_off === true && d.stripe === false && d.pay_link === "" && d.pending === "", "payments off: the Billing page shows no Pay button and no payment link");
{
  const before = stripeHits;
  [s, d] = await call("/api/pay/checkout", { id: "NS1" });
  assert(s === 503 && d.error === PAYMENTS_OFF && !d.url, "payments off: no checkout opens");
  [s, d] = await call("/api/pay/confirm", { id: "NS1", session: "cs_test_x" });
  assert(s === 503 && !d.ok, "payments off: nothing is confirmed as paid");
  assert((stripeHits) === before, "payments off: nothing is sent to Stripe");
}
{
  const page = readFileSync(new URL("../public/billing.html", import.meta.url), "utf8"), legal = readFileSync(new URL("../public/legal.html", import.meta.url), "utf8");
  assert(/if \(r\.payments_off\)[\s\S]{0,200}Payments are turned off/.test(page), "payments off: the Billing page says payments are turned off");
  assert(/Payments are turned off for now/.test(legal) && /it's a scam/.test(legal) && /payments are turned off for now, so we collect no payment details/.test(legal), "payments off: the Terms and Privacy say so");
}
db.raw.prepare("UPDATE orders SET pay_link = NULL WHERE id = 'NS1'").run();

// ---- messages while payments are off: no price and no buy button; when they run out, email support ----
{
  order("NM1", "in progress");
  let [s, d] = await call("/api/messages?id=NM1");
  assert(s === 200 && d.left === 5 && d.payments === false && d.price === 0, "payments off: messages show no price (5 included)");
  for (let i = 0; i < 5; i++) [s, d] = await call("/api/messages", { id: "NM1", text: "Question " + (i + 1) });
  assert(s === 200 && d.left === 0, "payments off: the 5 included messages can be sent");
  [s, d] = await call("/api/messages", { id: "NM1", text: "One more" });
  assert(s === 402 && d.needMessages === true && d.payments === false && !/\$/.test(d.error) && /support@nebuluxai\.com/.test(d.error), "payments off: a 6th message isn't sold; it points to email support (" + d.error + ")");
  const acct = readFileSync(new URL("../public/account.html", import.meta.url), "utf8");
  assert(/info\.payments === true \? `You've used your messages\. <a class="btn"/.test(acct) && /: `You've used the messages for this order\. Email <a href="mailto:support@nebuluxai\.com">/.test(acct), "payments off: the order page shows the buy-messages button only once payments are on, and support's email otherwise");
  const legal = readFileSync(new URL("../public/legal.html", import.meta.url), "utf8");
  assert(/Each order includes 5 messages/.test(legal) && /Once payments open, you can get 10 more messages for \$1/.test(legal) && /always free/.test(legal), "the Terms say each order includes 5 messages, and what more cost once payments open");
}
setPaymentsForTests(true); // from here on, payments as they will work once the owner turns them on
[s, d] = await call("/api/billing?id=NS1");
assert(s === 200 && d.stripe === true && d.amount === 5 && d.pending === "", "the Billing page knows payments are on and what's due");
[s, d] = await call("/api/billing?id=NS1", null, "bo-token");
assert(s === 404, "nobody else can see your order");
[s, d] = await call("/api/pay/checkout", { id: "NS1", amount: 1, price: 1, cents: 1 });
const f = created[0].form;
assert(s === 200 && d.url.startsWith("https://checkout.stripe.com/"), "Pay sends you to Stripe's checkout");
assert(created[0].auth === "Bearer sk_test_x", "the key goes to Stripe only in the header");
assert(f["line_items[0][price_data][unit_amount]"] === "500" && f.mode === "payment", "the amount comes from the order, not the browser");
assert(f.billing_address_collection === "required", "it asks for the full billing address");
assert(!Object.keys(f).some((k) => k.startsWith("payment_method_types")), "card, Cash App Pay, Klarna and bank are left to Stripe's settings");
assert(f["metadata[order_id]"] === "NS1" && f["metadata[due]"] === "deposit" && f.client_reference_id === "u1" && f.customer_email === "ann@known.com", "it says whose it is and what for");
assert(f.success_url === HOST + "/billing.html?id=NS1&session={CHECKOUT_SESSION_ID}" && f.cancel_url === HOST + "/billing.html?id=NS1", "it comes back to the Billing page");
assert(f["metadata[source]"] === "nebulux-sites" && f["metadata[kind]"] === undefined, "Nebulux AI's webhook leaves these alone");
[s, d] = await call("/api/pay/checkout", { id: "NS1" }, "ann-token", { ...env, STRIPE_SECRET_KEY: "" });
assert(s === 503 && /Nothing was charged/.test(d.error), "no key: nothing is charged");
[s, d] = await call("/api/billing?id=NS1", null, "ann-token", { ...env, STRIPE_SECRET_KEY: "" });
assert(d.stripe === false, "and the page says so");
stripeDown = true;
[s, d] = await call("/api/pay/checkout", { id: "NS1" });
stripeDown = false;
assert(s === 502 && /Nothing was charged/.test(d.error), "if Stripe fails it says nothing was charged");

// ---- coming back ----
[s, d] = await call("/api/pay/confirm", { id: "NS1", session: "pi_oldstyle" });
assert(s === 400, "only a checkout counts");
sessions.cs_cheap = paidSession("cs_cheap", { amount_total: 100 });
sessions.cs_other = paidSession("cs_other", { metadata: { order_id: "NS9", due: "deposit" } });
sessions.cs_due = paidSession("cs_due", { metadata: { order_id: "NS1", due: "rest5" } });
sessions.cs_who = paidSession("cs_who", { client_reference_id: "u2" });
sessions.cs_open = paidSession("cs_open", { status: "open", payment_status: "unpaid" });
for (const [c, why] of [["cs_cheap", "for less money"], ["cs_other", "for another order"], ["cs_due", "for something else that's due"], ["cs_who", "by someone else"], ["cs_open", "that was never finished"]]) {
  [s, d] = await call("/api/pay/confirm", { id: "NS1", session: c });
  assert(s === 400 && row("NS1").paid_total === 0 && row("NS1").status === "awaiting deposit", "a checkout " + why + " doesn't count");
}
mails = [];
sessions.cs_good = paidSession("cs_good");
[s, d] = await call("/api/pay/confirm", { id: "NS1", session: "cs_good" });
assert(s === 200 && d.status === "building" && row("NS1").paid_total === 5 && row("NS1").status === "building", "a paid checkout moves the order on");
assert(mails.some((m) => /paid \$5/.test(m.subject)) && mails.some((m) => /Payment received/.test(m.subject)), "you and the owner are emailed");
[s, d] = await call("/api/pay/confirm", { id: "NS1", session: "cs_good" });
assert(row("NS1").paid_total === 5 && row("NS1").status === "building", "opening the page again changes nothing");
order("NS4", "awaiting deposit");
db.raw.prepare("INSERT INTO payments (ppid, order_id, user_id, amount, kind, created_at) VALUES ('cs_twice', 'NS4', 'u1', 5, 'deposit', 'x')").run();
sessions.cs_twice = paidSession("cs_twice", { metadata: { order_id: "NS4", due: "deposit" } });
[s, d] = await call("/api/pay/confirm", { id: "NS4", session: "cs_twice" });
assert(s === 200 && d.already === true && row("NS4").paid_total === 0, "the same payment counts once");

// ---- bank payments ----
order("NS2", "awaiting deposit");
const bank = (id, pi) => { sessions[id] = paidSession(id, { payment_status: "unpaid", payment_intent: pi, metadata: { order_id: "NS2", due: "deposit" } }); };
bank("cs_bank", "pi_wait"); intents.pi_wait = { status: "processing" };
[s, d] = await call("/api/pay/confirm", { id: "NS2", session: "cs_bank" });
assert(s === 202 && d.processing === true && /few days/.test(d.error) && row("NS2").paid_total === 0, "a bank payment waits, and says so");
[s, d] = await call("/api/billing?id=NS2");
assert(d.pending === "cs_bank", "the Billing page remembers it, so nobody pays twice");
sessions.cs_bank.payment_status = "paid";
[s, d] = await call("/api/pay/confirm", { id: "NS2", session: "cs_bank" });
assert(s === 200 && row("NS2").status === "building" && row("NS2").pay_session === "", "when it clears the order moves on");
order("NS3", "awaiting deposit");
sessions.cs_bad = paidSession("cs_bad", { payment_status: "unpaid", payment_intent: "pi_bad", metadata: { order_id: "NS3", due: "deposit" } }); intents.pi_bad = { status: "processing" };
await call("/api/pay/confirm", { id: "NS3", session: "cs_bad" });
assert(row("NS3").pay_session === "cs_bad", "another bank payment is waiting");
intents.pi_bad = { status: "requires_payment_method" };
[s, d] = await call("/api/pay/confirm", { id: "NS3", session: "cs_bad" });
assert(s === 400 && row("NS3").pay_session === "" && row("NS3").paid_total === 0, "if the bank refuses, it's forgotten and they can pay again");

// ---- messages once payments are on: the 6th message offers 10 more for $1 ----
{
  let [s, d] = await call("/api/messages?id=NM1");
  assert(s === 200 && d.payments === true && d.price === 1 && d.block === 10, "payments on: more messages are offered (10 for $1)");
  [s, d] = await call("/api/messages", { id: "NM1", text: "One more" });
  assert(s === 402 && /Get 10 more for \$1/.test(d.error), "payments on: out of messages offers 10 more for $1");
}

// ---- the page ----
const page = readFileSync(new URL("../public/billing.html", import.meta.url), "utf8");
assert(/\/api\/pay\/checkout/.test(page) && !/js\.stripe\.com|pay\/intent|cardEl/.test(page), "the Billing page uses the checkout, with no card form of its own");
assert(/Cash App Pay, Klarna and bank/.test(page) && /full billing address/.test(page), "it says what's offered");
const src = readFileSync(new URL("../src/worker.js", import.meta.url), "utf8");
assert(!/payment_intents", \{/.test(src) && !/STRIPE_PUBLISHABLE_KEY/.test(src.replace(/\/\/.*$/gm, "")), "no leftovers from the old card form");

if (failed) { console.error(`\n${failed} failed`); process.exit(1); }

// home page says payments are off (2026-12-22), and the order form doesn't price extra messages.
{
  const home = readFileSync(new URL("../public/index.html", import.meta.url), "utf8"), acct2 = readFileSync(new URL("../public/account.html", import.meta.url), "utf8");
  if (PAYMENTS_ON === false) assert(/id="payoff"[^>]*>Payments are turned off for now, so nothing can be paid or charged yet\. You can still send a request free, and we'll email you when payments open\.<\/p>/.test(home), "payments off: the home page says so under the prices");
  assert(!/10 more cost \$1/.test(acct2), "the order form doesn't say extra messages cost $1 (the messages box says so only once payments are on)");
}

// sample site is labeled (2026-12-22): Golden Batch is ours, not a customer's, so no page calls it a real customer
// website or shows goldenbatch.com (a domain someone else owns); the FAQ says "reasonable changes" like the Terms.
{
  const home = readFileSync(new URL("../public/index.html", import.meta.url), "utf8"), ex = readFileSync(new URL("../public/examples.html", import.meta.url), "utf8");
  assert(!/goldenbatch\.com/.test(home.replace(/<span class="url" id="tUrl">goldenbatch\.com<\/span>/, "")) && !/goldenbatch\.com/.test(ex), "no page shows goldenbatch.com as a site we built");
  assert(!/Real websites\.<br>Built by us\./.test(home) && /Golden Batch is our own sample site/.test(home) && /Our sample site · cookie shop/.test(home) && /Our own sample cookie shop/.test(ex), "Golden Batch is labeled as our sample site");
  assert(!/we make changes until you're happy/.test(home) && (home.match(/we make reasonable changes until you're happy/g) || []).length === 2, "the FAQ says reasonable changes, like the Terms");
}
