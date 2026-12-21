# Temp Mail

A self-hosted disposable email service. Any address `anything@yourdomain.com` receives mail, and mail is deleted after 24 hours.

- **Backend** ([backend/app](backend/app)): FastAPI. One process runs the web API and an SMTP server (aiosmtpd) that accepts mail for your domain only. Mail is stored in SQLite and a background task deletes expired mail every 10 minutes.
- **Frontend** ([frontend](frontend)): React + TypeScript + Vite. It is built into static files and served by FastAPI.
- **Docker Compose** runs the app plus Caddy, which handles HTTPS.

## Deploy on a VPS

### 1. Check that inbound port 25 is open

Many providers block port 25. Check your provider's docs, or ask them to unblock it. Open ports 25, 80 and 443 in the VPS firewall.

### 2. DNS records

Example for domain `example.com` with the site at `mail.example.com` and the server at `203.0.113.10`:

| Type | Name | Value |
|---|---|---|
| A | `mail.example.com` | `203.0.113.10` |
| MX | `example.com` | `mail.example.com` (priority 10) |

The MX record sends all mail for `example.com` to this server. Use a domain you don't use for real email. You can also use a subdomain: set `DOMAIN=tmp.example.com` and add the MX record on `tmp.example.com`.

If the domain is on Cloudflare, set the `mail` A record to **DNS only** (grey cloud). Cloudflare's proxy doesn't pass SMTP.

### 3. Run it

```bash
git clone https://github.com/aayush-mhrzn7/tempmail.git
cd tempmail
cp .env.example .env    # set DOMAIN and SITE_ADDRESS
docker compose up -d --build
```

Open `https://mail.example.com`. Caddy gets the HTTPS certificate on first start, which can take a minute. Send an email to the address shown on the page and it should appear within a few seconds.

Useful commands:

```bash
docker compose logs -f app          # watch incoming mail and errors
git pull && docker compose up -d --build   # update
```

Mail is stored in the `mail-data` Docker volume.

## Local development

### Receive real email on your laptop (Cloudflare, no VPS)

Mail flow: sender → Cloudflare Email Routing (catch-all) → Email Worker ([email-worker](email-worker)) → Cloudflare Tunnel → FastAPI on your laptop.

Requirements: the domain is on Cloudflare and is **not** used for real email (Email Routing replaces its MX records, and catch-all rules only work on the apex domain). Install [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/) and Node.js (for `npx wrangler`).

1. Make a shared secret: `python3 -c "import secrets; print(secrets.token_urlsafe(32))"`
2. Start the backend and frontend (see below), with `DOMAIN=aayushmaharjan.com INGEST_SECRET=<secret>`.
3. Expose the backend through a tunnel:
   ```bash
   cloudflared tunnel login
   cloudflared tunnel create temp-mail
   cloudflared tunnel route dns temp-mail tempmail.aayushmaharjan.com
   cloudflared tunnel run --url http://localhost:8000 temp-mail
   ```
   Check: `curl https://tempmail.aayushmaharjan.com/api/config`
4. Deploy the Email Worker:
   ```bash
   cd email-worker
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put INGEST_SECRET    # paste the same secret
   ```
5. Dashboard → aayushmaharjan.com → **Email Routing** → enable it and accept the DNS records. Then **Routing rules** → **Catch-all address** → action **Send to a Worker** → `temp-mail-forwarder` → save and enable.
6. Open http://localhost:5173, copy the address and send it an email (or sign up somewhere with it).

The backend and the tunnel must be running, or senders get a bounce. Debug with `npx wrangler tail` in `email-worker/` and the uvicorn output. A bounce saying `(401)` means the secrets don't match.

### Run the app
Backend (Python 3.12+):

```bash
cd backend
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
DOMAIN=example.com uvicorn app.main:app --reload    # web on :8000, SMTP on :2525
```

Frontend, in a second terminal:

```bash
cd frontend
npm install
npm run dev    # http://localhost:5173, API calls go to :8000
```

Send a test email:

```bash
python3 -c "import smtplib; smtplib.SMTP('localhost', 2525).sendmail('alice@sender.com', ['test@example.com'], 'Subject: Hello\n\nIt works.')"
```

On the page, type `test` in **Custom name**, click **Use**, and the email shows up.

Parsing and storage checks: `cd backend && python3 test_storage.py`.

## API

| Route | Returns |
|---|---|
| `GET /api/config` | `{ domain, ttlMs }` |
| `GET /api/inbox/{address}` | latest 50 messages for the address |
| `GET /api/message/{id}` | parsed message: from, subject, date, text, html, attachment list |
| `GET /api/message/{id}/attachment/{index}` | attachment download |
| `POST /api/ingest` | raw email from the Email Worker; needs the `x-ingest-secret` header |

## Notes

- Inboxes are public: anyone who knows or guesses an address can read it. Random addresses are 10 characters; custom names are easy to guess.
- HTML email is shown in a sandboxed iframe with a CSP that blocks scripts and remote images.
- Messages over 5 MB are rejected. Mail for other domains is refused, and nothing is ever sent out.
- Incoming SMTP has no STARTTLS, so mail arrives unencrypted between the sender and your server. Senders still deliver it.
- Run uvicorn with one worker. A second worker would try to start a second SMTP server on the same port.
