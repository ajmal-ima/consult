# consult-pay

Small Cloudflare Worker behind the "Pay for a first call" button on
consult.ajmal.science. It creates Razorpay orders and checks payment
signatures, so the key secret never reaches the browser or this repo.

## Deploy (once)

1. Make a free Cloudflare account, then in this folder:
   `npm install` and `npx wrangler login`.
2. Add the keys as secrets (you'll be prompted to paste each one):
   `npx wrangler secret put RAZORPAY_KEY_ID`
   `npx wrangler secret put RAZORPAY_KEY_SECRET`
3. Set the price in `wrangler.toml` (`FIRST_CALL_PAISE`, e.g. 150000 = ₹1,500).
4. `npx wrangler deploy`. It prints a URL like
   `https://consult-pay.<you>.workers.dev`.
5. Put that URL in `data-api` on the `#pay-first-call` button in
   `../index.html`. The button stays hidden until it's set.

## Test locally

- `cp .dev.vars.example .dev.vars`, fill in the **test** keys, `npx wrangler dev`.
- Serve the site: `python -m http.server 8000` in the repo root, set
  `data-api="http://localhost:8787"`, open http://localhost:8000/#book and pay
  with a Razorpay test card (e.g. 4111 1111 1111 1111, any future date, any CVV).
- Unit tests (no network): `npm test`.

## Going live

Swap the secrets for live keys with the same `wrangler secret put` commands.
Check payments in the Razorpay dashboard; this Worker doesn't store anything.
