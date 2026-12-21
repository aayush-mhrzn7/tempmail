# Temp Mail

A self-hosted disposable email service. Any address `anything@yourdomain.com` receives mail, and mail is deleted after 24 hours (`TTL_HOURS`). The web UI looks like Gmail.

- **Guest mode** is the default: open the site and you get an address right away. The address belongs to that browser (an HttpOnly `guest` cookie) until it expires, and nobody else can read it or take it.
- **Accounts** (email + password, hashed with bcrypt) keep addresses on every device and save their mail until you delete it. Signing up saves your current guest address to the account. Sign-in is a JWT in an HttpOnly cookie, valid for 30 days, and each sign-in is recorded in the `sessions` table (time, IP, browser) so sign-out revokes it.
- Search, stars, unread/read, select several messages to delete or label them, delete addresses, and **All mail** across your addresses.
- **Labels** (accounts only): create them from the sidebar's **+** or from the **Label as** menu, apply them to one or many messages, and click one in the sidebar to see its mail.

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
cp .env.example .env    # set DOMAIN, SITE_ADDRESS and JWT_SECRET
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
2. Start the backend and frontend (see below), with `DOMAIN=aayushmaharjan.com` and `INGEST_SECRET` set in `.env`.
3. Expose the backend through a tunnel:
   ```bash
   cloudflared tunnel login
   cloudflared tunnel create temp-mail
   cloudflared tunnel route dns temp-mail tempmail.aayushmaharjan.com
   cloudflared tunnel run --url http://localhost:8000 temp-mail
   ```
   Check: `curl https://tempmail.aayushmaharjan.com/api/config` should print your domain.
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
uvicorn app.main:app --reload --env-file ../.env    # reads DOMAIN, JWT_SECRET etc. from .env; web on :8000, SMTP on :2525
```

Frontend, in a second terminal:

```bash
cd frontend
npm install
npm run dev    # http://localhost:5173, API calls go to :8000
```

Send a test email. With `DOMAIN=example.com` in `.env`, first type `test` in **Custom name** and click **Use**: mail is only accepted for addresses someone holds.

```bash
python3 -c "import smtplib; smtplib.SMTP('localhost', 2525).sendmail('alice@sender.com', ['test@example.com'], 'Subject: Hello\n\nIt works.')"
```

The email shows up within a few seconds.

Parsing and storage checks: `cd backend && python3 test_storage.py`.

## API

| Route | Returns |
|---|---|
| `POST /api/auth/signup`, `POST /api/auth/login` | `{ email, password }`; sets the session cookie |
| `POST /api/auth/logout` | revokes the session |
| `GET /api/auth/me` | `{ user }`, `null` for guests |
| `POST /api/guest/addresses` | `{ address }`; gives this browser a guest address and sets the `guest` cookie; 409 if someone holds it |
| `GET/POST /api/addresses`, `DELETE /api/addresses/{address}` | the account's saved addresses (delete also deletes their mail); POST works for free addresses and this browser's guest address |
| `GET /api/config` | `{ domain, ttlMs }` |
| `GET /api/inbox/{address}` | latest 100 messages; 403 unless this browser or account holds the address |
| `GET /api/messages` | latest 500 messages across your saved addresses (All mail) |
| `DELETE /api/message/{id}` | deletes a message |
| `GET/POST /api/labels`, `DELETE /api/labels/{id}` | the account's labels |
| `POST /api/messages/labels` | `{ ids, label, on }` adds or removes a label on messages |
| `GET /api/messages?label={id}` | mail with that label |
| `GET /api/message/{id}` | parsed message: from, subject, date, text, html, attachment list |
| `GET /api/message/{id}/attachment/{index}` | attachment download |
| `POST /api/ingest` | raw email from the Email Worker; needs the `x-ingest-secret` header |

## Security

- **Who can read what:** a guest address only from the browser that took it, a saved address only from its account. Everything else answers 403 or 404, including message ids and attachments.
- **Mail is only stored for addresses someone holds.** Mail for any other name is refused (SMTP `550`, or a "No such mailbox" bounce from the Worker). When a guest address expires, it and its mail are deleted, so the next person to take the name starts empty.
- **Reserved names:** `admin`, `administrator`, `postmaster`, `hostmaster`, `webmaster`, `abuse`, `root`, `security`, `ssl-admin` and similar can't be taken. Certificate authorities send domain verification mail to several of them. Add more with `RESERVED_NAMES`.
- **Rate limits** (in memory, per client IP): 300 API requests a minute, 5 sign-ups an hour, 20 sign-ins per 15 minutes per IP and 10 per email, 30 new guest addresses an hour. Accounts can hold up to 100 addresses and 200 labels. Set `CLIENT_IP_HEADER` only when every request passes through that proxy, or clients can fake their IP.
- **Browser protections:** writes with a foreign `Origin` are refused, cookies are HttpOnly and SameSite=Lax (Secure over HTTPS), and every response sends a Content-Security-Policy, `X-Frame-Options: DENY`, `nosniff`, `no-referrer` and HSTS over HTTPS.
- `/docs`, `/redoc` and `/openapi.json` are turned off. `/api/ingest` needs the shared secret.

## Notes

- Anyone can sign up. Sign-ins are rate limited, but there is no email verification.
- Logs go to stdout: mail received or refused, sign-ups, sign-ins (failed ones as warnings), sign-outs, cross-site requests, bad ingest secrets and cleanup. Set `LOG_LEVEL=DEBUG` for more.
- The font is Manrope, loaded from Google Fonts. Without internet it falls back to SF Pro on Apple devices and the system font elsewhere.
- HTML email is shown in a sandboxed iframe with a CSP that blocks scripts and remote images.
- Messages over 5 MB are rejected. Mail for other domains is refused, and nothing is ever sent out.
- Incoming SMTP has no STARTTLS, so mail arrives unencrypted between the sender and your server. Senders still deliver it.
- Run uvicorn with one worker. A second worker would try to start a second SMTP server on the same port.
