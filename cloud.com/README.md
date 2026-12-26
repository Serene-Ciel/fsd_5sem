# Sillage storefront

Run the storefront and admin portal with Node.js 18 or newer:

```sh
npm start
```

Open `http://localhost:10000` for the storefront and `http://localhost:10000/admin` for the private order dashboard.

## Server configuration

Set these environment variables on the server before deploying:

- `ADMIN_EMAIL`: administrator sign-in email.
- `ADMIN_PASSWORD`: administrator password; use a unique value with at least 16 characters. Access is disabled if either admin setting is missing.
- `OPENAI_API_KEY`: API key for the fragrance assistant. The key stays on the server and is never sent to the browser.
- `OPENAI_MODEL` (optional): model name; defaults to `gpt-4o-mini`.
- `OPENAI_BASE_URL` (optional): OpenAI-compatible API base URL; defaults to `https://api.openai.com/v1`.
- `PORT` (optional): server port; defaults to `10000`.

The assistant sends the visitor's message and a short product catalogue to the configured AI provider. The storefront does not send order or account details to that provider.

Orders, customer accounts, and newsletter opt-ins are saved to `orders.json`, `accounts.json`, and `newsletter.json` in the app directory. Use a persistent disk and HTTPS in production; the admin session cookie is marked `Secure` automatically for HTTPS connections. Order requests are recorded for staff follow-up; card payments, shipping-label creation, and email delivery are not connected.
