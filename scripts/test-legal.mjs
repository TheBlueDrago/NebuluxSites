// Offline test: the Terms and Privacy Policy (public/legal.html) say what the code really does (2026-12-22).
// Every company the site sends something to is named, the new-account deal matches the code, payments are
// described as off while they are, and old plans or times that no longer exist aren't promised.
// Run: node scripts/test-legal.mjs
import { readFileSync, readdirSync } from "node:fs";
const assert = (c, m) => {
  if (!c) {
    console.error("FAIL", m);
    process.exitCode = 1;
  } else console.log("ok", m);
};
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const legal = read("public/legal.html"), worker = read("src/worker.js"), help = read("public/help.js");
const text = legal.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ").replace(/&rsquo;/g, "'").replace(/&[a-z]+;/g, " ").replace(/\s+/g, " ");
const privacy = text.slice(text.indexOf("Privacy Policy Nebulux Sites"));
const pages = readdirSync(new URL("../public/", import.meta.url)).filter((n) => n.endsWith(".html") || n.endsWith(".js")).map((n) => read("public/" + n));

// ---- who gets what ----
assert(privacy.length > 500, "found the Privacy Policy section");
if (/nebuluxai\.com\/v1\/sites-help/.test(help)) assert(/Ask Nebula:.{0,160}Google Gemini, or Cloudflare's AI when Gemini is busy/.test(privacy) && /don't put private details/.test(privacy) && /Google Gemini \(or Cloudflare's AI when Gemini is busy\) for Ask Nebula/.test(privacy), "Ask Nebula: the Privacy Policy says questions go to Google Gemini, or Cloudflare's AI when Gemini is busy (free plan, may be reviewed)");
if (pages.some((h) => /fonts\.googleapis\.com|fonts\.gstatic\.com/.test(h))) assert(/load their fonts from Google Fonts/.test(privacy) && /Google Fonts for our fonts/.test(privacy), "Google Fonts: named while the pages load fonts from Google");
if (/"\/api\/feedback"/.test(worker)) assert(/Feedback:/.test(privacy), "feedback (bug reports, feature requests) is listed");
if (/"\/api\/review"/.test(worker)) assert(/Reviews:.{0,200}only after we approve it/.test(privacy), "reviews are listed, and shown only once approved");
// FTC rule on consumer reviews (16 CFR 465): reviews can't be hidden for being negative, or bought.
if (/"\/api\/review"/.test(worker)) {
  assert(/We show honest reviews whatever their stars, good or bad\. We only leave one out if it's spam, rude or hateful, shares someone's private details, or isn't about our work\./.test(legal), "the Terms say honest reviews are shown whatever their stars");
  assert(/We never pay or give anything for reviews/.test(legal), "and that reviews aren't paid for");
  assert(!/\breviews?\b[^\n]{0,120}(promo|discount|credit|reward)|(promo|discount|credit|reward)[^\n]{0,120}\breviews?\b/i.test(worker.replace(/Promo codes can't be used on this order now/g, "")), "nothing in the code rewards a review");
  assert(/Approve every honest review, low stars too/.test(readFileSync(new URL("../public/admin.html", import.meta.url), "utf8")), "the admin page reminds the owner to approve honest low-star reviews");
}
if (/"\/api\/hit"/.test(worker)) assert(/Page visits:/.test(privacy), "page-visit counts are listed");
assert(/Messages:/.test(privacy), "order messages are listed");
assert(/Resend for email/.test(privacy) && /Cloudflare for hosting/.test(privacy), "hosting and email providers are named");

// ---- payments and the new-account deal ----
const off = /export let PAYMENTS_ON = (true|false);/.exec(worker);
assert(off, "found PAYMENTS_ON in src/worker.js");
if (off && off[1] === "false") {
  assert(/Payments are turned off for now\./.test(text) && /payments are turned off for now, so we collect no payment details/.test(privacy), "while PAYMENTS_ON is false, both the Terms and the Privacy Policy say payments are off");
  assert(/Once payments open, \$5 when accepted/.test(text), "the summary at the top doesn't say $5 is charged now");
}
const deal = /const FIRST_OFF = (\d+), FIRST_DAYS = (\d+);/.exec(worker);
assert(deal, "found the new-account deal in src/worker.js");
if (deal) assert(new RegExp(`within ${deal[2]} days of making your account, we take ${deal[1]}% off`).test(text), `the Terms describe the deal the code gives (${deal[1]}% off, first ${deal[2]} days)`);

// ---- getting the website: weekly plans from the day it's finished (Vidish 2026-12-23), like the code ----
const terms = text.slice(text.indexOf("Terms of Service Nebulux Sites"), text.indexOf("User Agreement When you make"));
const everywhere = [["legal.html", text], ...["index.html", "account.html", "billing.html", "help.js", "ready.html", "admin.html"].map((n) => [n, read("public/" + n)])];
assert(terms.length > 3000 && /3 weeks or 5 weeks: you get your website as soon as it's finished, before it's fully paid\./.test(terms) && /you keep being charged, one payment each week, until the full price is paid/.test(terms), "the Terms: weekly payers get their website when it's finished, and keep being charged until the full price is paid");
assert(/One payment: when your website is finished, you pay the rest, and you get your website as soon as it's paid/.test(terms), "the Terms: one payment gets it once it's paid");
for (const [n, t] of everywhere) assert(!/hold your website|when it is fully paid|ZIP when it's fully paid|get the ZIP when it's fully paid|ZIP comes when it is all paid/i.test(t), n + " doesn't say a weekly website is held until it's fully paid");
{
  const d = terms.slice(terms.indexOf("3. Delivery, timing and priority"), terms.indexOf("4. Changes"));
  assert(/dashboard as a ZIP file, and email it to you/.test(d) && /download it again any time/.test(d) && /for as long as you have your account/.test(d), "the Terms' delivery section promises the ZIP on the dashboard and by email, to download again any time");
  assert(/Your finished website:.{0,400}download it again from your dashboard any time/.test(privacy), "and the Privacy Policy says the same");
}
assert(/export const canHaveZip = [^\n]*paysWeekly\(o\) && o\.status === "awaiting payment"/.test(worker) && !/status !== "complete"\) return \{ ok: false/.test(worker), "the code sends a weekly website when it's finished");
assert(/Refunds cover the part you didn't get\./.test(terms) && /we refund what you paid for the part we didn't deliver/.test(terms) && !/Other payments for work already done aren't refundable/.test(terms), "the Terms: refunds cover the part that wasn't delivered");

// ---- who owns it, and copyright complaints ----
assert(/you own the website we made for you/.test(terms) && /You don't own those parts: you can use them under their own licenses/.test(terms) && !/is yours to use\./.test(terms), "the Terms: they own the website, except parts that belong to others under their own licenses");
assert(/12\. Copyright complaints/.test(terms) && /copies your work without permission, email us at support@nebuluxai\.com/.test(terms) && /under penalty of perjury/.test(terms), "the Terms say how to send a copyright complaint, to support@nebuluxai.com");

// ---- how long a banned email is kept ----
{
  const days = /export const BAN_DAYS = (\d+);/.exec(worker);
  assert(days && +days[1] === 365 && /blocked list for 12 months/.test(privacy) && /DELETE FROM banned_emails WHERE at <= \?/.test(worker), "a banned email is kept for 12 months, as the Privacy Policy says, and then deleted");
}

// ---- nothing that no longer exists ----
assert(!/Monthly plans/i.test(text) && !/1–2 weeks, 2–3 weeks or about 1 month/.test(text), "no monthly plans or old plan times are promised");
const plans = /export const PAY_PLANS = \{([\s\S]*?)\n\};/.exec(worker);
assert(plans && /weeks3/.test(plans[1]) && /weeks5/.test(plans[1]) && /3-week or 5-week plan can't be cancelled once accepted/.test(text), "the plans named in the Terms (3 and 5 weeks) are the ones the code has");
assert(/delete your account from your dashboard/.test(text) && /"\/api\/account\/delete"/.test(worker), "the Terms say accounts can be deleted from the dashboard, which they can");

// ---- the robot check (2026-12-22): account.html loads Cloudflare Turnstile, so the Privacy section names it ----
{
  const acct = readFileSync(new URL("../public/account.html", import.meta.url), "utf8");
  if (/challenges\.cloudflare\.com\/turnstile/.test(acct)) assert(/Cloudflare for hosting and the "I'm not a robot" check on sign-up and Forgot password/.test(text), "Privacy: names Cloudflare's robot check, which sign-up and Forgot password load");
}

// ---- the date ----
const m = /Last updated ([A-Z][a-z]+ \d{1,2}, \d{4})/.exec(legal);
assert(m && !isNaN(Date.parse(m[1])), "the page has a real Last updated date" + (m ? ` (${m[1]})` : ""));
