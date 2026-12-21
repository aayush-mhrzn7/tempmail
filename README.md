# Temp Mail

A disposable email service on Cloudflare. Any address `anything@yourdomain.com` receives mail, and mail is deleted after 24 hours.

- **Email Routing** catch-all sends every incoming email to the Worker.
- **Worker** ([src/index.js](src/index.js)) stores the raw email in **R2** and the metadata in **D1**, serves the API, and runs an hourly cron that deletes expired mail.
- **Frontend** ([public/index.html](public/index.html)) is a single static page served by the same Worker.

## Prerequisites

- A Cloudflare account (the free plan is enough).
- A domain whose DNS is on Cloudflare. Email Routing only works for domains in your Cloudflare account. Use a domain (or subdomain) that you don't use for real email, because the catch-all takes all of its mail.
- Node.js 18 or newer.

## Deploy

```bash
npm install
npx wrangler login

# 1. Create the database and the bucket
npx wrangler d1 create temp-mail      # copy the printed database_id into wrangler.jsonc
npx wrangler r2 bucket create temp-mail

# 2. Edit wrangler.jsonc: set "DOMAIN" to your domain and "database_id" to the value from step 1

# 3. Create the table and deploy
npm run db:init
npm run deploy
```

R2 must be enabled once on your account (Dashboard → R2 → Purchase/Enable, free tier). Wrangler will tell you if it isn't.

### Connect email to the Worker

1. Dashboard → your domain → **Email** → **Email Routing** → **Get started / Enable**. Accept the MX and TXT records it offers to add.
2. **Routing rules** → **Catch-all address** → Edit → Action **Send to a Worker** → Destination **temp-mail** → Save, and make sure the catch-all is **enabled**.
3. Open the Worker URL that `npm run deploy` printed (`https://temp-mail.<you>.workers.dev`), copy the address, and send it an email from Gmail or similar. It should appear within a few seconds.

### Optional: serve the site on your own domain

Dashboard → Workers & Pages → temp-mail → Settings → **Domains & Routes** → Add → Custom domain, for example `mail.yourdomain.com`.

### Optional: safety net for storage

Dashboard → R2 → temp-mail → Settings → **Object lifecycle rules** → delete objects after 2 days. This removes any raw email left behind if a D1 write ever fails.

## Local development

```bash
npm run db:init:local
npm run dev
```

Simulate an incoming email:

```bash
cat > test.eml <<'EOF'
From: Alice <alice@sender.com>
To: test@example.com
Subject: Hello
Content-Type: text/plain

It works.
EOF
curl -X POST 'http://localhost:8787/cdn-cgi/handler/email?from=alice@sender.com&to=test@example.com' --data-binary @test.eml
```

Then open http://localhost:8787, choose custom name `test`, and the email shows up. (`DOMAIN` in `wrangler.jsonc` must match the domain in `to=`.)

## API

| Route | Returns |
|---|---|
| `GET /api/config` | `{ domain, ttlMs }` |
| `GET /api/inbox/:address` | latest 50 messages for the address |
| `GET /api/message/:id` | parsed message: from, subject, text, html, attachment list |
| `GET /api/message/:id/attachment/:index` | attachment download |

## Notes

- Inboxes are public: anyone who knows or guesses an address can read it. Random addresses are 10 characters long; custom names are easy to guess.
- HTML email is shown in a sandboxed iframe with a CSP that blocks scripts and remote images.
- Messages over 5 MB are rejected. There is no outbound mail.
