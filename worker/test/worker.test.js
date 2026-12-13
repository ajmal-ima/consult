import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker from "../src/index.js";

const env = {
  RAZORPAY_KEY_ID: "rzp_test_dummy",
  RAZORPAY_KEY_SECRET: "dummy_secret",
  ALLOWED_ORIGINS: "https://consult.ajmal.science",
  FIRST_CALL_PAISE: "150000",
  CURRENCY: "INR",
};
const customer = { name: "Asha", email: "asha@example.com", need: "School quantum club" };
const call = (path, body, e = env) =>
  worker.fetch(new Request("https://w.test" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://consult.ajmal.science" },
    body: JSON.stringify(body),
  }), e);

test("create-order uses the server price and returns the order", async (t) => {
  let sent;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent = JSON.parse(init.body);
    assert.equal(init.headers.Authorization, "Basic " + btoa("rzp_test_dummy:dummy_secret"));
    return new Response(JSON.stringify({ id: "order_X", amount: sent.amount, currency: "INR" }), { status: 200 });
  });
  const res = await call("/api/create-order", { item: "first-call", amount: 1, customer });
  assert.equal(res.status, 200);
  assert.equal(sent.amount, 150000);
  assert.deepEqual(sent.notes, { item: "first-call", product: "45-minute first call", ...customer });
  assert.deepEqual(await res.json(), {
    order_id: "order_X",
    amount: 150000,
    currency: "INR",
    key_id: "rzp_test_dummy",
    product: "45-minute first call",
  });
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://consult.ajmal.science");
});

test("create-order carries the preferred date and time note", async (t) => {
  let sent;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent = JSON.parse(init.body);
    return new Response(JSON.stringify({ id: "order_D", amount: sent.amount, currency: "INR" }), { status: 200 });
  });
  const res = await call("/api/create-order", {
    item: "career-session",
    customer: { ...customer, date: "2026-12-20", when: "6pm IST" },
  }, { ...env, CAREER_SESSION_PAISE: "99900" });
  assert.equal(res.status, 200);
  assert.equal(sent.notes.date, "2026-12-20");
  assert.equal(sent.notes.when, "6pm IST");
});

test("the time note is stored exactly as typed, never normalised", async (t) => {
  let sent;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent = JSON.parse(init.body);
    return new Response(JSON.stringify({ id: "order_E", amount: sent.amount, currency: "INR" }), { status: 200 });
  });
  const odd = "7pm IST / 19:00 IST, GMT+5:30 (after 6)";
  const res = await call("/api/create-order", {
    item: "first-call",
    customer: { ...customer, date: "2026-12-20", when: odd },
  });
  assert.equal(res.status, 200);
  assert.equal(sent.notes.when, odd);
});

test("the notification prints the time note exactly as typed", async (t) => {
  const mails = [];
  t.mock.method(globalThis, "fetch", async (url, init) => { mails.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); });
  const odd = "7pm IST / 19:00 IST, GMT+5:30 (after 6)";
  const body = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_Z", order_id: "order_Z", amount: 244900, currency: "INR", email: "", notes: { ...customer, date: "2026-12-20", when: odd } } } },
  });
  const sig = createHmac("sha256", "whsec").update(body).digest("hex");
  const res = await worker.fetch(new Request("https://w.test/api/razorpay-webhook", {
    method: "POST", headers: { "X-Razorpay-Signature": sig }, body,
  }), hookEnv);
  assert.equal(res.status, 200);
  assert.ok(mails[0].text.includes(odd), mails[0].text);
});

test("create-order rejects amounts under 100 paise and unknown items", async () => {
  assert.equal((await call("/api/create-order", { item: "first-call", customer }, { ...env, FIRST_CALL_PAISE: "99" })).status, 400);
  assert.equal((await call("/api/create-order", { item: "nope", customer })).status, 400);
  assert.equal((await call("/api/create-order", { item: "career-session", customer })).status, 400);
});

test("create-order serves the career session at its own price and names it", async (t) => {
  let sent;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent = JSON.parse(init.body);
    return new Response(JSON.stringify({ id: "order_C", amount: sent.amount, currency: "INR" }), { status: 200 });
  });
  const res = await call("/api/create-order", { item: "career-session", customer }, { ...env, CAREER_SESSION_PAISE: "99900" });
  assert.equal(res.status, 200);
  assert.equal(sent.amount, 99900);
  assert.equal(sent.notes.product, "30-minute career session");
  assert.equal(sent.notes.item, "career-session");
  assert.equal((await res.json()).product, "30-minute career session");
});

test("create-order maps Razorpay auth failure to 401 and other errors to 500", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 401 }));
  assert.equal((await call("/api/create-order", { item: "first-call", customer })).status, 401);
  t.mock.restoreAll();
  t.mock.method(globalThis, "fetch", async () => new Response('{"error":{"description":"bad"}}', { status: 400 }));
  assert.equal((await call("/api/create-order", { item: "first-call", customer })).status, 500);
});

test("verify-payment accepts a correct signature and rejects a wrong one", async () => {
  const sig = createHmac("sha256", "dummy_secret").update("order_X|pay_Y").digest("hex");
  const ok = await call("/api/verify-payment", { razorpay_order_id: "order_X", razorpay_payment_id: "pay_Y", razorpay_signature: sig });
  assert.equal(ok.status, 200);
  const bad = await call("/api/verify-payment", { razorpay_order_id: "order_X", razorpay_payment_id: "pay_Y", razorpay_signature: sig.replace(/.$/, "0") === sig ? sig.replace(/.$/, "1") : sig.replace(/.$/, "0") });
  assert.equal(bad.status, 400);
  const missing = await call("/api/verify-payment", { razorpay_order_id: "order_X" });
  assert.equal(missing.status, 400);
});

test("create-order requires a name and a valid email", async () => {
  assert.equal((await call("/api/create-order", { item: "first-call" })).status, 400);
  assert.equal((await call("/api/create-order", { item: "first-call", customer: { name: "A", email: "nope" } })).status, 400);
});

const hookEnv = { ...env, RAZORPAY_WEBHOOK_SECRET: "whsec", RESEND_API_KEY: "re_x", NOTIFY_EMAIL: "me@example.com" };
const hookBody = JSON.stringify({
  event: "payment.captured",
  payload: { payment: { entity: { id: "pay_Y", order_id: "order_X", amount: 244900, currency: "INR", email: "asha@example.com", notes: customer } } },
});
const hook = (body, sig) => worker.fetch(new Request("https://w.test/api/razorpay-webhook", {
  method: "POST", headers: { "X-Razorpay-Signature": sig }, body,
}), hookEnv);

test("webhook emails the booking when the signature is right", async (t) => {
  const mails = [];
  t.mock.method(globalThis, "fetch", async (url, init) => { mails.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); });
  const sig = createHmac("sha256", "whsec").update(hookBody).digest("hex");
  const res = await hook(hookBody, sig);
  assert.equal(res.status, 200);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "me@example.com");
  assert.equal(mails[0].reply_to, "asha@example.com");
  assert.match(mails[0].text, /School quantum club/);
  assert.match(mails[0].text, /pay_Y/);
});

test("webhook emails every address in NOTIFY_EMAIL, and replies to the buyer", async (t) => {
  const mails = [];
  t.mock.method(globalThis, "fetch", async (url, init) => { mails.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); });
  const sig = createHmac("sha256", "whsec").update(hookBody).digest("hex");
  const env2 = { ...hookEnv, NOTIFY_EMAIL: "me@example.com, also@example.com" };
  const res = await worker.fetch(new Request("https://w.test/api/razorpay-webhook", {
    method: "POST", headers: { "X-Razorpay-Signature": sig }, body: hookBody,
  }), env2);
  assert.equal(res.status, 200);
  assert.deepEqual(mails.map((m) => m.to), ["me@example.com", "also@example.com"]);
  assert.deepEqual(mails.map((m) => m.reply_to), ["asha@example.com", "asha@example.com"]);
});

test("webhook rejects a bad signature and sends nothing", async (t) => {
  const f = t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  assert.equal((await hook(hookBody, "nope")).status, 400);
  assert.equal(f.mock.callCount(), 0);
});

test("webhook returns 500 when the email fails, so Razorpay retries", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 500 }));
  const sig = createHmac("sha256", "whsec").update(hookBody).digest("hex");
  assert.equal((await hook(hookBody, sig)).status, 500);
});

test("the notification shows the name, email and the payer's phone together", async (t) => {
  const mails = [];
  t.mock.method(globalThis, "fetch", async (url, init) => { mails.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); });
  const body = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_P", order_id: "order_P", amount: 99900, currency: "INR", email: "buyer@example.com", contact: "+919876543210", notes: { ...customer } } } },
  });
  const sig = createHmac("sha256", "whsec").update(body).digest("hex");
  const res = await worker.fetch(new Request("https://w.test/api/razorpay-webhook", {
    method: "POST", headers: { "X-Razorpay-Signature": sig }, body,
  }), hookEnv);
  assert.equal(res.status, 200);
  assert.match(mails[0].text, /Name:  Asha/);
  assert.match(mails[0].text, /Email: asha@example.com/);
  assert.match(mails[0].text, /Phone: \+919876543210/);
});

test("the notification leaves the phone line out when Razorpay has no contact", async (t) => {
  const mails = [];
  t.mock.method(globalThis, "fetch", async (url, init) => { mails.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); });
  const body = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_Q", order_id: "order_Q", amount: 99900, currency: "INR", email: "buyer@example.com", notes: { ...customer } } } },
  });
  const sig = createHmac("sha256", "whsec").update(body).digest("hex");
  await worker.fetch(new Request("https://w.test/api/razorpay-webhook", {
    method: "POST", headers: { "X-Razorpay-Signature": sig }, body,
  }), hookEnv);
  assert.match(mails[0].text, /Name:  Asha/);
  assert.doesNotMatch(mails[0].text, /Phone:/);
});
