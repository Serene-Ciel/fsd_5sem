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
- `GEMINI_MODEL` (optional): Gemini model; defaults to `gemini-2.5-flash`. Choose a model enabled for your Google AI Studio project.
- `GEMINI_BASE_URL` (optional): Gemini OpenAI-compatible API base URL; defaults to `https://generativelanguage.googleapis.com/v1beta/openai`.
- `OPENAI_API_KEY`: optional OpenAI API key, used if `GEMINI_API_KEY` is not set.
- `OPENAI_MODEL` (optional): model name; defaults to `gpt-4o-mini`.
- `OPENAI_BASE_URL` (optional): OpenAI-compatible API base URL; defaults to `https://api.openai.com/v1`.
- `PORT` (optional): server port; defaults to `10000`.

In Render, add `GEMINI_API_KEY` as an environment secret and optionally set `GEMINI_MODEL`; do not add the key to storefront code or commit it. If both provider keys are configured, Gemini is used first; otherwise the OpenAI-compatible OpenAI integration remains available. The assistant sends the visitor's message and a short product catalogue to the configured provider, never order or account details.

The local catalogue matcher recommends in-stock products based on notes, occasion, and stated Rs. budget. It runs when no provider key is configured and automatically takes over if the configured provider returns an error, times out, or returns an unusable reply. The assistant response indicates when it used this fallback. Free-tier provider quotas still apply to generative replies; a quota or availability error falls back to catalogue recommendations.

Orders, customer accounts, newsletter opt-ins, and contact inquiries are saved to `orders.json`, `accounts.json`, `newsletter.json`, and `inquiries.json` in the app directory. The private admin dashboard lists orders and inquiries. Use a persistent disk and HTTPS in production; the admin session cookie is marked `Secure` automatically for HTTPS connections.

The storefront contact details are intentionally blank and configurable in the `STORE_CONTACT` constant near the top of the inline script in `cloud.html` (`email`, `phone`, and `grievanceOfficer`). Add verified client details before publishing. The displayed privacy, terms, shipping, refund, returns, and accessibility text is a realistic starting point and should be reviewed and approved by the client/legal advisor before production launch.

Checkout records an order request and the customer's preferred payment method: UPI/QR after confirmation, cash on delivery, or bank transfer. No payment is processed by the site. Staff must verify availability, charges, and delivery with the customer; card payments, payment-provider credentials, shipping-label creation, and email delivery are not connected.
