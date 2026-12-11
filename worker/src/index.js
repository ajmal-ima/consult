// Razorpay Standard Checkout backend for consult.ajmal.science.
// Runs as a Cloudflare Worker. The site itself stays static on GitHub Pages.
//
// Secrets live only in Cloudflare (wrangler secret put / dashboard), never in git:
//   RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET
// Plain vars (wrangler.toml): ALLOWED_ORIGINS, FIRST_CALL_PAISE, CURRENCY
//
//   POST /api/create-order   { item: "first-call", customer: { name, email, need } }  -> { order_id, amount, currency, key_id }
//   POST /api/verify-payment { razorpay_order_id, razorpay_payment_id, razorpay_signature } -> { ok: true }

const RAZORPAY_ORDERS = "https://api.razorpay.com/v1/orders";
const MIN_PAISE = 100;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      return json({ error: "Payments are not configured yet" }, 500, cors);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Invalid JSON" }, 400, cors);
    }

    if (url.pathname === "/api/create-order") return createOrder(body, env, cors);
    if (url.pathname === "/api/verify-payment") return verifyPayment(body, env, cors);
    return json({ error: "Not found" }, 404, cors);
  },
};

// Prices are set here on the server, so the browser can't change what is charged.
function priceFor(item, env) {
  const prices = { "first-call": parseInt(env.FIRST_CALL_PAISE, 10) };
  return prices[item];
}

async function createOrder(body, env, cors) {
  const amount = priceFor(body && body.item, env);
  if (!Number.isInteger(amount)) return json({ error: "Unknown item" }, 400, cors);
  if (amount < MIN_PAISE) return json({ error: "Amount must be at least 100 paise" }, 400, cors);

  const customer = cleanCustomer(body.customer);
  if (!customer) return json({ error: "Please give your name and a valid email" }, 400, cors);

  const currency = env.CURRENCY || "INR";
  const receipt = `consult_${Date.now()}`;

  let res;
  try {
    res = await fetch(RAZORPAY_ORDERS, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Basic " + btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`),
      },
      body: JSON.stringify({ amount, currency, receipt, notes: { item: body.item, ...customer } }),
    });
  } catch {
    return json({ error: "Could not reach Razorpay" }, 500, cors);
  }

  if (res.status === 401) return json({ error: "Razorpay rejected the API keys" }, 401, cors);
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    const msg = detail && detail.error && detail.error.description;
    return json({ error: msg || "Razorpay could not create the order" }, 500, cors);
  }

  const order = await res.json();
  return json(
    { order_id: order.id, amount: order.amount, currency: order.currency, key_id: env.RAZORPAY_KEY_ID },
    200,
    cors
  );
}

// Name, email and a short note travel with the order, so they show in the
// Razorpay dashboard next to the payment. Razorpay caps each note at 256 chars.
function cleanCustomer(c) {
  if (!c || typeof c !== "object") return null;
  const clip = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");
  const name = clip(c.name, 100);
  const email = clip(c.email, 200);
  const need = clip(c.need, 250);
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return { name, email, need };
}

async function verifyPayment(body, env, cors) {
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = body || {};
  if (![orderId, paymentId, signature].every((v) => typeof v === "string" && v.length > 0)) {
    return json({ error: "Missing payment fields" }, 400, cors);
  }

  const expected = await hmacSha256Hex(env.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`);
  if (!timingSafeEqual(expected, signature)) {
    return json({ ok: false, error: "Signature mismatch" }, 400, cors);
  }
  return json({ ok: true, order_id: orderId, payment_id: paymentId }, 200, cors);
}

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get("Origin") || "";
  const headers = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
  if (allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(data, status, extra) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extra },
  });
}
