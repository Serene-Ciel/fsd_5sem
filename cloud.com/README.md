# Sillage storefront

Run the storefront and admin portal with Node.js 18 or newer:

```sh
npm start
```

Open `http://localhost:10000` for the storefront, `/shop` for the full catalogue, `/products/<id>` for a product detail page, and `/admin` for the private operations dashboard.

## Server configuration

Set these environment variables on the server before deploying:

- `ADMIN_EMAIL`: administrator sign-in email.
- `ADMIN_PASSWORD`: administrator password; use a unique value with at least 16 characters. Access is disabled if either admin setting is missing.
- `GEMINI_API_KEY`: optional Google AI Studio/Gemini key. When set, Gemini is the preferred generative assistant; store it as a secret in Render's Environment settings. The key stays on the server and is never sent to the browser.
- `DATABASE_URL`: optional PostgreSQL connection string. When set, products, orders, coupons, newsletter subscriptions, customer accounts, inquiries, activity events, and hashed session records use PostgreSQL; production connections use SSL. Without it, local development uses the existing JSON-file storage fallback.
- `ALLOWED_ORIGINS` (optional): comma-separated, full trusted origins for CORS. Same-origin requests and `*.onrender.com` are allowed by default.
- `OPENAI_API_KEY`: optional OpenAI API key, used if `GEMINI_API_KEY` is not set.
- `OPENAI_MODEL` (optional): model name; defaults to `gpt-4o-mini`.
- `OPENAI_BASE_URL` (optional): OpenAI-compatible API base URL; defaults to `https://api.openai.com/v1`.
- `PORT` (optional): server port; defaults to `10000`.

In Render, add `GEMINI_API_KEY` as an environment secret; do not add the key to storefront code or commit it. Gemini uses Google's native `v1beta/models/<model>:generateContent` endpoint and tries `gemini-3.5-flash-lite`, then `gemini-3.8-flash` only when the previous model returns HTTP 404. Gemini failure logs include the endpoint URL with the key redacted and Google's JSON error. If both provider keys are configured, Gemini is used first; otherwise the OpenAI-compatible OpenAI integration remains available. The assistant sends the visitor's message and a short product catalogue to the configured provider, never order or account details.

The local catalogue matcher recommends in-stock products based on notes, occasion, and stated Rs. budget. It runs when no provider key is configured and automatically takes over if the configured provider returns an error, times out, or returns an unusable reply. The assistant response indicates when it used this fallback. Free-tier provider quotas still apply to generative replies; a quota or availability error falls back to catalogue recommendations.

When PostgreSQL is configured, the server auto-initializes database tables for products, orders, coupons, newsletter subscribers, users, inquiries, activity events, and sessions. Signed-in customers can view orders placed while signed in; admins can review recent account, order, inquiry, newsletter, product, and session activity. Session tokens are stored as SHA-256 hashes, not plaintext. Without PostgreSQL, local development uses JSON files for orders, accounts, newsletter opt-ins, inquiries, and activity, with in-memory sessions.

The JSON fallback is for local development only and is not durable on Render's ephemeral filesystem. Set `DATABASE_URL` before accepting production customer data. Existing JSON records are not automatically imported into PostgreSQL; back them up and migrate them before switching a store with existing data. The private admin dashboard lists orders, inquiries, and activity, and provides product create, edit, and delete actions when PostgreSQL is configured.

See [DEPLOYMENT.md](./DEPLOYMENT.md) for the Render environment and custom-domain checklist.

The storefront contact details are intentionally blank and configurable in the `STORE_CONTACT` constant near the top of the inline script in `cloud.html` (`email`, `phone`, and `grievanceOfficer`). Add verified client details before publishing. The displayed privacy, terms, shipping, refund, returns, and accessibility text is a realistic starting point and should be reviewed and approved by the client/legal advisor before production launch.

Checkout records an order request and the customer's preferred payment method: UPI/QR after confirmation, cash on delivery, or bank transfer. No payment is processed by the site. Staff must verify availability, charges, and delivery with the customer; card payments, payment-provider credentials, shipping-label creation, and email delivery are not connected.
