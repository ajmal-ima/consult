// Razorpay Standard Checkout for the "Pay for a first call" button.
// The order is created and the payment verified by the consult-pay Worker
// (see worker/). This file only ever sees the public key id, never the secret.
(function () {
  var btn = document.getElementById("pay-first-call");
  var status = document.getElementById("pay-status");
  if (!btn) return;
  var api = (btn.getAttribute("data-api") || "").replace(/\/$/, "");
  if (!api) return; // Worker not deployed yet: keep the button hidden.
  btn.hidden = false;

  function say(msg, kind) {
    status.textContent = msg;
    status.className = "aside pay-status" + (kind ? " " + kind : "");
  }

  function post(path, data) {
    return fetch(api + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) throw new Error(body.error || "Something went wrong (" + res.status + ")");
        return body;
      });
    });
  }

  function verify(resp) {
    say("Checking the payment…");
    return post("/api/verify-payment", {
      razorpay_order_id: resp.razorpay_order_id,
      razorpay_payment_id: resp.razorpay_payment_id,
      razorpay_signature: resp.razorpay_signature,
    }).then(function () {
      say("Paid, thank you. I'll email you within a day to fix a time. Payment id: " + resp.razorpay_payment_id, "ok");
    }).catch(function (err) {
      say("The payment went through but I couldn't confirm it here (" + err.message + "). Please email me the payment id " + resp.razorpay_payment_id + ".", "err");
    });
  }

  btn.addEventListener("click", function () {
    if (typeof window.Razorpay !== "function") {
      say("The payment window didn't load. Check your connection and try again.", "err");
      return;
    }
    btn.disabled = true;
    say("Opening the payment window…");
    post("/api/create-order", { item: "first-call" }).then(function (order) {
      var rzp = new window.Razorpay({
        key: order.key_id,
        order_id: order.order_id,
        amount: order.amount,
        currency: order.currency,
        name: "Ajmal Ibn Mohammed Althaf",
        description: "First consultation call",
        theme: { color: "#3b4fa0" },
        handler: function (resp) { btn.disabled = false; verify(resp); },
        modal: {
          ondismiss: function () { btn.disabled = false; say("Payment cancelled. Nothing was charged."); },
        },
      });
      rzp.on("payment.failed", function (resp) {
        btn.disabled = false;
        var why = resp && resp.error && resp.error.description;
        say("Payment failed" + (why ? ": " + why : "") + ". You can try again.", "err");
      });
      rzp.open();
    }).catch(function (err) {
      btn.disabled = false;
      say("Couldn't start the payment: " + err.message, "err");
    });
  });
})();
