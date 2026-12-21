import asyncio
import hmac
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote

from aiosmtpd.controller import Controller
from fastapi import FastAPI, Header, HTTPException, Request, Response
from fastapi.staticfiles import StaticFiles

from . import db, mail

DOMAIN = os.environ["DOMAIN"].lower()
TTL_MS = int(os.environ.get("TTL_HOURS", "24")) * 3_600_000
SMTP_PORT = int(os.environ.get("SMTP_PORT", "2525"))
STATIC_DIR = Path(os.environ.get("STATIC_DIR", "static"))
# Shared with the Cloudflare Email Worker. Empty disables /api/ingest.
INGEST_SECRET = os.environ.get("INGEST_SECRET", "")
MAX_SIZE = 5 * 1024 * 1024  # 5 MB


class MailHandler:
    async def handle_RCPT(self, server, session, envelope, address, rcpt_options):
        # Accept only our own domain, so the server is never used as a relay.
        if not is_ours(address):
            return "550 5.7.1 Relaying denied"
        envelope.rcpt_tos.append(address)
        return "250 OK"

    async def handle_DATA(self, server, session, envelope):
        store(envelope.rcpt_tos, envelope.mail_from, envelope.content)
        return "250 OK"


def is_ours(address: str) -> bool:
    return address.lower().endswith("@" + DOMAIN)


def store(recipients: list[str], mail_from: str, raw: bytes) -> None:
    sender, subject = mail.sender_and_subject(mail.parse(raw))
    for rcpt in recipients:
        db.insert(rcpt, sender or mail_from, subject, raw)


async def cleanup_loop() -> None:
    while True:
        await asyncio.to_thread(db.delete_older_than, int(time.time() * 1000) - TTL_MS)
        await asyncio.sleep(600)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    db.init()
    # The SMTP server lives in this process, so run uvicorn with a single worker.
    smtp = Controller(MailHandler(), hostname="0.0.0.0", port=SMTP_PORT, data_size_limit=MAX_SIZE)
    smtp.start()
    cleanup = asyncio.create_task(cleanup_loop())
    yield
    cleanup.cancel()
    smtp.stop()


app = FastAPI(lifespan=lifespan)


@app.get("/api/config")
def config() -> dict:
    return {"domain": DOMAIN, "ttlMs": TTL_MS}


@app.post("/api/ingest")
async def ingest(
    request: Request,
    x_ingest_secret: str = Header(""),
    x_mail_from: str = Header(""),
    x_rcpt_to: str = Header(""),
) -> dict:
    """Receives raw email from the Cloudflare Email Worker."""
    # Check the secret before reading the body, so strangers can't upload anything.
    if not INGEST_SECRET or not hmac.compare_digest(x_ingest_secret.encode(), INGEST_SECRET.encode()):
        raise HTTPException(401, "Bad secret")
    if not is_ours(x_rcpt_to):
        raise HTTPException(400, "Recipient is not on our domain")
    raw = await request.body()
    if len(raw) > MAX_SIZE:
        raise HTTPException(413, "Message too large")
    await asyncio.to_thread(store, [x_rcpt_to], x_mail_from, raw)
    return {"ok": True}


@app.get("/api/inbox/{address}")
def inbox(address: str) -> list[dict]:
    return db.inbox(address)


@app.get("/api/message/{message_id}")
def message(message_id: str) -> dict:
    raw = db.raw(message_id)
    if raw is None:
        raise HTTPException(404, "Not found")
    return mail.to_json(mail.parse(raw))


@app.get("/api/message/{message_id}/attachment/{index}")
def attachment(message_id: str, index: int) -> Response:
    raw = db.raw(message_id)
    found = raw and mail.attachment(mail.parse(raw), index)
    if not found:
        raise HTTPException(404, "Not found")
    filename, content = found
    # Always a download with a neutral type, so an HTML attachment can't run on our origin.
    return Response(
        content,
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename or 'attachment')}",
            "X-Content-Type-Options": "nosniff",
        },
    )


# The built React app. In development Vite serves it instead.
if STATIC_DIR.is_dir():
    app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
