# Temp Mail

A disposable email web app with a Gmail-style UI, built with Next.js. Mail comes from [Maildrop](https://maildrop.cc), a free public temp mail service, so you don't need your own domain, DNS records or a mail server. Addresses look like `anything@maildrop.cc`.

- **Guest mode** is the default: open the site and you get an address right away. Guest mail is deleted here after 24 hours (`TTL_HOURS`).
- **Accounts** (email + password, hashed with bcrypt) save addresses and keep a copy of their mail until you delete it. Signing up saves your current guest address to the account. Sign-in is a JWT in an HttpOnly cookie, valid for 30 days, and each sign-in is recorded in the `sessions` table (time, IP, browser) so sign-out revokes it.
- Search, stars, unread/read, select several messages to delete or label them, delete addresses, and **All mail** across your addresses.
- **Labels** (accounts only): create them from the sidebar's **+** or from the **Label as** menu, apply them to one or many messages, and click one in the sidebar to see its mail.

**Privacy:** every Maildrop inbox is public. Anyone who knows or guesses the name can read it on maildrop.cc. Saving an address to an account only stops other users of *this* app from reading it. Don't use it for anything sensitive.

## How it works

- [app/api](app/api): Route Handlers for auth, addresses, labels and mail.
- [lib/server/sync.ts](lib/server/sync.ts): when an inbox is viewed, the server asks Maildrop's GraphQL API for new mail (at most every 10 seconds per address) and copies each new message's raw source into SQLite. Every copied message id is recorded, so deleted mail isn't copied back. Maildrop keeps only about the last 10 messages per inbox, so the local copy is what lets accounts keep more.
- [lib/server/db.ts](lib/server/db.ts): SQLite with Node's built-in `node:sqlite`, no native modules.
- [lib/server/mail.ts](lib/server/mail.ts): parses messages with postal-mime.
- [components](components): the React UI, rendered only in the browser.
- Expired guest mail is deleted during syncs, at most every 10 minutes.

## Run locally

Node.js 24 or newer.

```bash
cp .env.example .env    # set JWT_SECRET
npm install
npm run dev             # http://localhost:3000
```

Send an email to the address shown on the page. It shows up within about 10 seconds. To try it with existing mail, type `test` in **Custom name** and click **Use**: `test@maildrop.cc` is a busy public inbox.

Checks: `npm test` (parsing, storage and sync), `npm run typecheck`, `npm run build`.

## Deploy on a VPS

DNS: an A record for `SITE_ADDRESS` (for example `mail.example.com`) pointing to the server. Open ports 80 and 443.

```bash
git clone https://github.com/aayush-mhrzn7/tempmail.git
cd tempmail
cp .env.example .env    # set JWT_SECRET and SITE_ADDRESS
docker compose up -d --build
```

Caddy gets the HTTPS certificate on first start. Mail is stored in the `mail-data` Docker volume. Run one instance only: the sync throttle lives in memory and SQLite is a local file.

Without Docker: `npm run build && npm start` behind any HTTPS reverse proxy.

## API

| Route | Returns |
|---|---|
| `POST /api/auth/signup`, `POST /api/auth/login` | `{ email, password }`; sets the session cookie |
| `POST /api/auth/logout` | revokes the session |
| `GET /api/auth/me` | `{ user }`, `null` for guests |
| `GET/POST /api/addresses`, `DELETE /api/addresses/{address}` | the account's saved addresses (delete also deletes their mail here) |
| `GET /api/config` | `{ domain, ttlMs }` |
| `GET /api/inbox/{address}` | syncs from Maildrop, then the latest 100 messages; 403 if the address is saved to another account |
| `GET /api/messages` | latest 500 messages across your saved addresses (All mail) |
| `GET /api/messages?label={id}` | mail with that label |
| `POST /api/messages/labels` | `{ ids, label, on }` adds or removes a label on messages |
| `GET/POST /api/labels`, `DELETE /api/labels/{id}` | the account's labels |
| `GET /api/message/{id}` | parsed message: from, subject, date, text, html, attachment list |
| `DELETE /api/message/{id}` | deletes the copy here; Maildrop keeps its own until it expires there |
| `GET /api/message/{id}/attachment/{index}` | attachment download |

## Notes

- Anyone can sign up. Failed sign-ins wait 1 second, but there is no lockout or rate limit yet.
- Maildrop's API has no key and no published rate limit. All mail syncs every saved address, so an account with many addresses makes many requests.
- Maildrop refuses some senders, and messages over 5 MB are skipped. Nothing is ever sent out.
- HTML email is shown in a sandboxed iframe with a CSP that blocks scripts and remote images. Attachments always download as `application/octet-stream`.
- The font is Manrope via `next/font`, downloaded at build time and served by the app.
- `node:sqlite` is still marked experimental in Node 24, so Node prints an ExperimentalWarning. The Dockerfile hides it.
