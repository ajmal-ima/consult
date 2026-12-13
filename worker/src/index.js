// Razorpay Standard Checkout backend for consult.ajmal.science.
// Runs as a Cloudflare Worker. The site itself stays static on GitHub Pages.
//
// Secrets live only in Cloudflare (wrangler secret put / dashboard), never in git:
//   RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET
//   RAZORPAY_WEBHOOK_SECRET, RESEND_API_KEY   (for booking emails)
// Plain vars (wrangler.toml): ALLOWED_ORIGINS, FIRST_CALL_PAISE, CAREER_SESSION_PAISE,
//   CURRENCY, NOTIFY_EMAIL (comma-separated: every address gets the booking mail),
//   MAIL_FROM (sender; optional, enables the buyer receipt)
//
//   POST /api/create-order   { item: "first-call" | "career-session", customer: { name, email, need } }
//                            -> { order_id, amount, currency, key_id, product }
//   POST /api/razorpay-webhook  (called by Razorpay on payment.captured; emails you the booking)
//   POST /api/verify-payment { razorpay_order_id, razorpay_payment_id, razorpay_signature } -> { ok: true }

const RAZORPAY_ORDERS = "https://api.razorpay.com/v1/orders";
const MIN_PAISE = 100;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);
    if (url.pathname === "/api/razorpay-webhook") return handleWebhook(request, env);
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

// Prices and names are set here on the server, so the browser can't change what is
// charged, and the order always says what was bought.
const PRODUCTS = {
  "first-call": { priceVar: "FIRST_CALL_PAISE", label: "45-minute first call" },
  "career-session": { priceVar: "CAREER_SESSION_PAISE", label: "30-minute career session" },
};

function productFor(item, env) {
  const product = PRODUCTS[item];
  if (!product) return null;
  const amount = parseInt(env[product.priceVar], 10);
  if (!Number.isInteger(amount)) return null;
  return { amount, label: product.label };
}

async function createOrder(body, env, cors) {
  const item = body && body.item;
  const product = productFor(item, env);
  if (!product) return json({ error: "Unknown item" }, 400, cors);
  const amount = product.amount;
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
      body: JSON.stringify({
        amount,
        currency,
        receipt,
        notes: { item, product: product.label, ...customer },
      }),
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
    { order_id: order.id, amount: order.amount, currency: order.currency, key_id: env.RAZORPAY_KEY_ID, product: product.label },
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
  const out = { name, email, need };
  // When they want the call, and any time or timezone note. Optional: the page
  // asks for a date, but an order without one is still a real order.
  const date = clip(c.date, 20);
  const when = clip(c.when, 80);
  if (date) out.date = date;
  if (when) out.when = when;
  return out;
}

// "2026-12-20" -> "Sat, 20 Dec 2026", so the email says the day they picked.
function readableDate(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toUTCString().slice(0, 16);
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

// Razorpay calls this after a payment is captured. We check its signature
// (HMAC-SHA256 of the raw body with the webhook secret), then email the booking.
async function handleWebhook(request, env) {
  if (!env.RAZORPAY_WEBHOOK_SECRET) return json({ error: "Webhook not configured" }, 500);
  const raw = await request.text();
  const signature = request.headers.get("X-Razorpay-Signature") || "";
  const expected = await hmacSha256Hex(env.RAZORPAY_WEBHOOK_SECRET, raw);
  if (!timingSafeEqual(expected, signature)) return json({ error: "Bad signature" }, 400);

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  if (event.event !== "payment.captured") return json({ ok: true, ignored: event.event }, 200);

  const p = (event.payload && event.payload.payment && event.payload.payment.entity) || {};
  const notes = p.notes || {};
  const booking = {
    name: notes.name || "",
    email: notes.email || p.email || "",
    need: notes.need || "",
    product: notes.product || "consultation",
    date: notes.date || "",
    when: notes.when || "",
    phone: p.contact || notes.phone || "",
    amount: ((p.amount || 0) / 100).toLocaleString("en-IN", { style: "currency", currency: p.currency || "INR" }),
    paymentId: p.id || "",
    orderId: p.order_id || "",
  };

  if (env.RESEND_API_KEY && env.NOTIFY_EMAIL) {
    // NOTIFY_EMAIL is a comma-separated list: every address gets the booking mail,
    // and reply goes to the buyer from whichever mailbox he answers in.
    const owners = env.NOTIFY_EMAIL.split(",").map((s) => s.trim()).filter(Boolean);
    let sent = true;
    for (const to of owners) {
      const ok = await sendEmail(env, {
        to,
        reply_to: booking.email || undefined,
        subject: `New booking: ${booking.product}, ${booking.name || booking.email || booking.paymentId}`,
        text: buildNotification(booking),
      });
      if (!ok) sent = false;
    }
    // A failed send returns 500 so Razorpay retries the webhook later.
    if (!sent) return json({ error: "Email failed" }, 500);

    if (env.MAIL_FROM && booking.email) {
      await sendEmail(env, {
        to: booking.email,
        reply_to: owners[0],
        subject: "Your call with Ajmal",
        text: [
          `Hi ${booking.name || "there"},`,
          "",
          `Thanks for booking a ${booking.product} (${booking.amount}, payment ${booking.paymentId}).`,
          ...(booking.date
            ? [`You asked for ${readableDate(booking.date)}${booking.when ? `, ${booking.when}` : ""}.`]
            : []),
          "I'll email you within a day to fix a time. If anything changes, just reply to this email.",
          "",
          "Ajmal",
          "consult.ajmal.science",
        ].join("\n"),
      });
    }
  }
  return json({ ok: true }, 200);
}

// The booking email. The preferred date and any time note go near the top, so the
// first thing he reads is when they want the call.
function buildNotification(booking) {
  const lines = [`${booking.name || "Someone"} paid ${booking.amount} for a ${booking.product}.`, ""];
  if (booking.date) {
    lines.push(`When:  ${readableDate(booking.date)} (${booking.date})${booking.when ? `, ${booking.when}` : ""}`, "");
  } else if (booking.when) {
    lines.push(`When:  ${booking.when}`, "");
  }
  lines.push(
    `Name:  ${booking.name}`,
    `Email: ${booking.email}`,
    ...(booking.phone ? [`Phone: ${booking.phone}`] : []),
    `Topic: ${booking.need}`,
    "",
    `Payment: ${booking.paymentId}`,
    `Order:   ${booking.orderId}`,
    "",
    "Reply to this email to write to them directly."
  );
  return lines.join("\n");
}

async function sendEmail(env, msg) {
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.RESEND_API_KEY}` },
      body: JSON.stringify({ from: env.MAIL_FROM || "consult.ajmal.science <onboarding@resend.dev>", ...msg }),
    });
    return res.ok;
  } catch {
    return false;
  }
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
