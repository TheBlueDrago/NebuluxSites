// Offline test of banned emails (owner 2026-12-23: "ban ... from logging into any website"): an email on the
// banned_emails list can't sign up, log in, check a code, reset its password or use Google sign-in, and a session
// it already had stops working. In-memory SQLite stands in for D1. Run: node scripts/test-ban.mjs
import { DatabaseSync } from "node:sqlite";
import worker, { BAN_DAYS } from "../src/worker.js";

let failed = 0;
const assert = (c, m) => { if (!c) { failed++; console.error("FAIL", m); } else console.log("ok", m); };
const sql = new DatabaseSync(":memory:");
sql.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT, pw_hash TEXT, pw_salt TEXT, verified INTEGER, created_at TEXT, signup_net TEXT);
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id TEXT, expires INTEGER);
CREATE TABLE trusted (token_hash TEXT PRIMARY KEY, user_id TEXT, expires INTEGER);
CREATE TABLE codes (email TEXT PRIMARY KEY, code_hash TEXT, expires INTEGER, tries INTEGER DEFAULT 0);
CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, kind TEXT, user_id TEXT, email TEXT, detail TEXT, ip TEXT, ua TEXT);
CREATE TABLE hits (k TEXT PRIMARY KEY, n INTEGER);`);
const stmt = (q, args = []) => ({
  bind: (...a) => stmt(q, a),
  first: async (col) => { const r = sql.prepare(q).get(...args); return r === undefined ? null : col ? r[col] : { ...r }; },
  all: async () => ({ results: sql.prepare(q).all(...args).map((r) => ({ ...r })) }),
  run: async () => ({ meta: { changes: sql.prepare(q).run(...args).changes } }),
});
const DB = { prepare: (q) => stmt(q), batch: async (l) => Promise.all(l.map((s) => s.run())) };
const sent = [];
globalThis.fetch = async (url, init) => {
  if (String(url).includes("api.resend.com")) { sent.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); }
  throw new Error("unexpected fetch " + url);
};
const env = { DB, RESEND_API_KEY: "test" };
let n = 0;
const post = (path, body, headers = {}) => worker.fetch(new Request("https://nebuluxsites.example" + path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113." + (++n % 250), ...headers }, body: JSON.stringify(body) }), env);

// someone with an account and a session, before the ban
const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
sql.prepare("INSERT INTO users VALUES ('u1', 'banned@example.com', 'B', 'x', 'y', 1, '2026-12-01', '')").run();
sql.prepare("INSERT INTO sessions VALUES (?, 'u1', ?)").run(await sha("tok-1"), Date.now() + 86400000);
const me = () => worker.fetch(new Request("https://nebuluxsites.example/api/me", { headers: { cookie: "ns_session=tok-1" } }), env);
let r = await me();
const before = r.status === 200 && !!((await r.json()).user || {}).id ? 200 : r.status;
// the ban (what the owner's list gets)
sql.exec("CREATE TABLE IF NOT EXISTS banned_emails (email TEXT PRIMARY KEY, at INTEGER NOT NULL)");
sql.prepare("INSERT INTO banned_emails VALUES ('banned@example.com', ?)").run(Date.now());
r = await me();
const meBody = await r.json().catch(() => ({}));
assert(before === 200 && (r.status === 401 || meBody.user == null), "a session the banned email already had stops working");
for (const [path, body] of [["/api/signup", { email: "Banned@Example.com", password: "Violet-Harbor-58", name: "B" }], ["/api/login", { email: "banned@example.com", password: "whatever-pass-1" }], ["/api/verify", { email: "banned@example.com", code: "123456" }], ["/api/reset/finish", { email: "banned@example.com", password: "Violet-Harbor-58", code: "123456" }]]) {
  r = await post(path, body);
  const j = await r.json();
  assert(r.status === 403 && /can't be used on Nebulux Sites/.test(j.error) && /support@nebuluxai\.com/.test(j.error), path + " refuses the banned email (any capitals)");
}
r = await post("/api/resend", { email: "banned@example.com" });
assert(r.status === 200 && sent.length === 0, "no code is emailed to a banned address");
r = await post("/api/reset/start", { email: "banned@example.com" });
assert(sent.length === 0, "Forgot password sends it nothing either (the answer looks the same, so the list can't be found out)");
// someone else is unaffected
r = await post("/api/signup", { email: "fine@example.com", password: "Violet-Harbor-58", name: "F" });
assert(r.status === 200 && (await r.json()).needCode === true && sent.length === 1, "other emails sign up as usual");
// a ban lasts 12 months (the Privacy Policy says so), then that email can sign up again
sql.prepare("UPDATE banned_emails SET at = ?").run(Date.now() - (BAN_DAYS - 1) * 86400000);
r = await post("/api/signup", { email: "banned@example.com", password: "Violet-Harbor-58", name: "B" });
assert(BAN_DAYS === 365 && r.status === 403, "a day before 12 months, the ban still counts");
sql.prepare("UPDATE banned_emails SET at = ?").run(Date.now() - (BAN_DAYS + 1) * 86400000);
r = await me();
assert(!!((await r.json()).user || {}).id, "after 12 months it has ended");
{
  // a fresh copy of the server deletes bans that are over, and keeps the others
  sql.prepare("INSERT INTO banned_emails VALUES ('new@example.com', ?)").run(Date.now());
  const again = (await import("../src/worker.js?fresh")).default;
  await again.fetch(new Request("https://nebuluxsites.example/api/me"), env);
  assert(sql.prepare("SELECT group_concat(email) AS e FROM banned_emails").get().e === "new@example.com", "and the email is deleted from the list, while newer bans stay");
}
// no list yet: nobody is banned and nothing breaks
sql.exec("DROP TABLE banned_emails");
r = await post("/api/signup", { email: "other@example.com", password: "Violet-Harbor-58", name: "O" });
assert(r.status === 200, "without the list, sign-up works as before");
// Google sign-in sends a banned email back with the reason (account.html shows it)
{
  const src = (await import("node:fs")).readFileSync(new URL("../src/worker.js", import.meta.url), "utf8");
  const page = (await import("node:fs")).readFileSync(new URL("../public/account.html", import.meta.url), "utf8");
  assert(/emailBanned\(db, email\)\) return new Response\(null, \{ status: 302, headers: \{ location: origin \+ "\/account\.html\?google=banned"/.test(src), "Google sign-in refuses a banned email before any account is made");
  assert(/gq === "banned"/.test(page), "the account page says why");
}
console.log(failed ? `\n${failed} failed` : "\nall ban checks passed");
process.exit(failed ? 1 : 0);
