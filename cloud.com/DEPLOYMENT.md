# Sillage deployment checklist

## Render service

- Keep the web service root directory set to `cloud.com`, with `npm install` as the build command and `npm start` as the start command.
- In **Render → Environment**, add:
  - `DATABASE_URL`: the PostgreSQL connection string from Render, Neon, or Supabase. Production connections use SSL.
  - `ADMIN_EMAIL`: the private administrator sign-in address.
  - `ADMIN_PASSWORD`: a unique password of at least 16 characters.
  - `GEMINI_API_KEY`: the server-side Google AI Studio key. Never add it to frontend code.
  - `ALLOWED_ORIGINS` (optional): comma-separated full origins, such as `https://sillage.example.com`. The same-origin storefront and `*.onrender.com` are allowed by default.
- `PORT` is provided by Render. The server listens on `0.0.0.0`.
- PostgreSQL tables for products, orders, coupons, newsletter subscribers, customer accounts, inquiries, activity events, and hashed sessions are initialized automatically at startup. Customer orders are linked to an account only when the customer is signed in; guests can still place orders.
- Set `DATABASE_URL` before accepting production customer data. JSON files and in-memory sessions are a local-development fallback only; Render's ephemeral filesystem and process memory are not durable storage.
- Existing JSON records are not automatically imported into PostgreSQL. If the current service has accounts, orders, newsletter subscribers, or inquiries in JSON files, export and migrate them before switching the production service to PostgreSQL.
- Enable managed PostgreSQL backups and verify recovery procedures before launch. The app does not currently run payment processing or email delivery.
- Confirm `/` and `/admin` load over HTTPS and test registration/sign-in, customer order history, guest checkout, newsletter signup, inquiries, coupons, admin order updates, product CRUD, and activity history after deploy.

## Custom domain and automatic SSL

- Add the custom domain in **Render → Settings → Custom Domains** and copy the DNS records Render displays for that domain.
- At GoDaddy, Namecheap, or Cloudflare, create the requested `CNAME` record for a subdomain (commonly `www`) pointing to the Render hostname. For an apex/root domain, use the `A` record value Render supplies; use any additional records Render requests.
- Remove conflicting DNS records, then wait for DNS propagation. Keep Cloudflare proxy mode compatible with Render's domain verification while the certificate is issued.
- Wait for Render to verify the domain and provision its automatic TLS certificate before enabling HTTPS-only redirects or testing secure admin cookies.
- If cross-origin requests from another trusted site are required, add that site's full HTTPS origin to `ALLOWED_ORIGINS`; storefront-to-API requests on the same origin need no extra entry.

The application code and this checklist do not add a domain to a Render service or edit registrar DNS. Those provider-side steps require the chosen domain, Render service access, and DNS-provider access.
