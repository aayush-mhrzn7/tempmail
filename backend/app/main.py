import asyncio
import hmac
import logging
import os
import re
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote

import bcrypt
import jwt
from aiosmtpd.controller import Controller
from fastapi import Cookie, Depends, FastAPI, Header, HTTPException, Request, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import db, mail

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("tempmail")

DOMAIN = os.environ["DOMAIN"].lower()
TTL_MS = int(os.environ.get("TTL_HOURS", "24")) * 3_600_000
SMTP_PORT = int(os.environ.get("SMTP_PORT", "2525"))
STATIC_DIR = Path(os.environ.get("STATIC_DIR", "static"))
# Shared with the Cloudflare Email Worker. Empty disables /api/ingest.
INGEST_SECRET = os.environ.get("INGEST_SECRET", "")
# Signs the session JWTs. Changing it signs everyone out.
JWT_SECRET = os.environ["JWT_SECRET"]
MAX_SIZE = 5 * 1024 * 1024  # 5 MB
SESSION_DAYS = 30
NAME_RE = re.compile(r"^[a-z0-9._-]{1,64}$")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
# Checked against when the email is unknown, so a wrong email takes as long as a wrong password.
DUMMY_HASH = bcrypt.hashpw(b"dummy-password", bcrypt.gensalt())


class MailHandler:
    async def handle_RCPT(self, server, session, envelope, address, rcpt_options):
        # Accept only our own domain, so the server is never used as a relay.
        if not is_ours(address):
            log.info("SMTP refused recipient %s from %s", address, session.peer[0])
            return "550 5.7.1 Relaying denied"
        envelope.rcpt_tos.append(address)
        return "250 OK"

    async def handle_DATA(self, server, session, envelope):
        try:
            await asyncio.to_thread(store, envelope.rcpt_tos, envelope.mail_from, envelope.content)
        except Exception:
            log.exception("Could not store mail for %s", envelope.rcpt_tos)
            return "451 4.3.0 Temporary failure, try again later"
        return "250 OK"


def is_ours(address: str) -> bool:
    return address.lower().endswith("@" + DOMAIN)


def store(recipients: list[str], mail_from: str, raw: bytes) -> None:
    parsed = mail.parse(raw)
    sender, subject = mail.sender_and_subject(parsed)
    snippet = mail.snippet(parsed)
    for rcpt in recipients:
        db.insert(rcpt, sender or mail_from, subject, raw, snippet)
        log.info("Mail for %s from %s (%d bytes)", rcpt.lower(), sender or mail_from, len(raw))


async def cleanup_loop() -> None:
    while True:
        try:
            deleted = await asyncio.to_thread(db.delete_older_than, int(time.time() * 1000) - TTL_MS)
            if deleted:
                log.info("Deleted %d expired guest messages", deleted)
        except Exception:
            log.exception("Cleanup failed")
        await asyncio.sleep(600)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    db.init()
    # The SMTP server lives in this process, so run uvicorn with a single worker.
    smtp = Controller(MailHandler(), hostname="0.0.0.0", port=SMTP_PORT, data_size_limit=MAX_SIZE)
    smtp.start()
    log.info("Receiving mail for @%s on SMTP port %d. Cloudflare ingest is %s", DOMAIN, SMTP_PORT,
             "on" if INGEST_SECRET else "off")
    cleanup = asyncio.create_task(cleanup_loop())
    yield
    cleanup.cancel()
    smtp.stop()


app = FastAPI(lifespan=lifespan)


# Accounts


def client_ip(request: Request) -> str | None:
    # Behind Cloudflare Tunnel every request comes from localhost, so use Cloudflare's header when present.
    return request.headers.get("cf-connecting-ip") or (request.client.host if request.client else None)


def session_claims(session: str) -> dict | None:
    try:
        return jwt.decode(session, JWT_SECRET, algorithms=["HS256"])
    except jwt.InvalidTokenError:
        return None


def current_user(session: str = Cookie("")) -> dict | None:
    """The signed-in user, or None for guests."""
    claims = session and session_claims(session)
    return db.session_user(str(claims.get("sid", ""))) if claims else None


def require_user(user: dict | None = Depends(current_user)) -> dict:
    if not user:
        raise HTTPException(401, "Sign in first")
    return user


def start_session(user: dict, request: Request, response: Response) -> dict:
    expires = int(time.time()) + SESSION_DAYS * 86400
    sid = db.create_session(user["id"], expires * 1000, client_ip(request), request.headers.get("user-agent"))
    token = jwt.encode({"sub": user["id"], "sid": sid, "exp": expires}, JWT_SECRET, algorithm="HS256")
    response.set_cookie(
        "session",
        token,
        max_age=SESSION_DAYS * 86400,
        httponly=True,
        samesite="lax",
        secure=request.headers.get("x-forwarded-proto", request.url.scheme) == "https",
    )
    return {"id": user["id"], "email": user["email"]}


class Credentials(BaseModel):
    email: str
    password: str


@app.post("/api/auth/signup")
def signup(body: Credentials, request: Request, response: Response) -> dict:
    email = body.email.strip().lower()
    password = body.password.encode()
    if len(email) > 254 or not EMAIL_RE.match(email):
        raise HTTPException(400, "Enter a valid email address")
    if not 8 <= len(password) <= 72:  # bcrypt only uses the first 72 bytes
        raise HTTPException(400, "Password must be 8 to 72 characters")
    user_id = db.create_user(email, bcrypt.hashpw(password, bcrypt.gensalt()).decode())
    if not user_id:
        raise HTTPException(409, "An account with this email already exists")
    log.info("New account %s from %s", email, client_ip(request))
    return start_session({"id": user_id, "email": email}, request, response)


@app.post("/api/auth/login")
def login(body: Credentials, request: Request, response: Response) -> dict:
    email = body.email.strip().lower()
    password = body.password.encode()
    user = db.user_by_email(email)
    stored = user["password_hash"].encode() if user else DUMMY_HASH
    if not (len(password) <= 72 and bcrypt.checkpw(password, stored) and user):
        log.warning("Failed sign-in for %s from %s", email, client_ip(request))
        time.sleep(1)  # shortcut: slows guessing but is no real rate limit; add one if signups are public
        raise HTTPException(401, "Wrong email or password")
    log.info("Sign-in %s from %s", email, client_ip(request))
    return start_session(user, request, response)


@app.post("/api/auth/logout")
def logout(response: Response, session: str = Cookie("")) -> dict:
    claims = session and session_claims(session)
    if claims:
        db.revoke_session(str(claims.get("sid", "")))
        log.info("Sign-out of user %s", claims.get("sub"))
    response.delete_cookie("session")
    return {"ok": True}


@app.get("/api/auth/me")
def me(user: dict | None = Depends(current_user)) -> dict:
    return {"user": user}


# Addresses


class AddressBody(BaseModel):
    address: str


@app.get("/api/addresses")
def my_addresses(user: dict = Depends(require_user)) -> list[dict]:
    return db.addresses(user["id"])


@app.post("/api/addresses")
def claim_address(body: AddressBody, user: dict = Depends(require_user)) -> dict:
    address = body.address.strip().lower()
    name, _, domain = address.partition("@")
    if domain != DOMAIN or not NAME_RE.match(name):
        raise HTTPException(400, "Use only letters, numbers, dot, dash or underscore")
    if not db.claim(address, user["id"]):
        raise HTTPException(409, "This address belongs to another account")
    return {"ok": True}


@app.delete("/api/addresses/{address}")
def delete_address(address: str, user: dict = Depends(require_user)) -> dict:
    if not db.delete_address(address.lower(), user["id"]):
        raise HTTPException(404, "Not found")
    log.info("User %s deleted address %s", user["email"], address.lower())
    return {"ok": True}


# Mail


def can_read(address: str, user: dict | None) -> bool:
    """Guest addresses are open to anyone who knows them. Saved addresses only to their owner."""
    owner = db.owner(address)
    return owner is None or (user is not None and owner == user["id"])


def readable_message(message_id: str, user: dict | None):
    row = db.message(message_id)
    if row is None or not can_read(row["address"], user):
        raise HTTPException(404, "Not found")
    return row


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
        log.warning("Ingest with a bad secret from %s", client_ip(request))
        raise HTTPException(401, "Bad secret")
    if not is_ours(x_rcpt_to):
        log.info("Ingest refused recipient %s", x_rcpt_to)
        raise HTTPException(400, "Recipient is not on our domain")
    raw = await request.body()
    if len(raw) > MAX_SIZE:
        log.info("Ingest refused %d bytes for %s: too large", len(raw), x_rcpt_to)
        raise HTTPException(413, "Message too large")
    await asyncio.to_thread(store, [x_rcpt_to], x_mail_from, raw)
    return {"ok": True}


@app.get("/api/inbox/{address}")
def inbox(address: str, user: dict | None = Depends(current_user)) -> list[dict]:
    if not can_read(address, user):
        raise HTTPException(403, "This address belongs to an account")
    return db.inbox(address, user["id"] if user else None)


@app.get("/api/messages")
def all_messages(label: str | None = None, user: dict = Depends(require_user)) -> list[dict]:
    return db.all_messages(user["id"], label)


# Labels


class LabelBody(BaseModel):
    name: str


class SetLabelBody(BaseModel):
    ids: list[str]
    label: str
    on: bool


@app.get("/api/labels")
def my_labels(user: dict = Depends(require_user)) -> list[dict]:
    return db.labels(user["id"])


@app.post("/api/labels")
def create_label(body: LabelBody, user: dict = Depends(require_user)) -> dict:
    name = " ".join(body.name.split())
    if not 1 <= len(name) <= 40:
        raise HTTPException(400, "Label names are 1 to 40 characters")
    label = db.create_label(user["id"], name)
    if not label:
        raise HTTPException(409, "You already have a label with this name")
    return label


@app.delete("/api/labels/{label_id}")
def delete_label(label_id: str, user: dict = Depends(require_user)) -> dict:
    if not db.delete_label(user["id"], label_id):
        raise HTTPException(404, "Not found")
    return {"ok": True}


@app.post("/api/messages/labels")
def set_label(body: SetLabelBody, user: dict = Depends(require_user)) -> dict:
    """Adds or removes one label on several messages. Only on mail of the user's own saved addresses."""
    if db.label_owner(body.label) != user["id"] or not 1 <= len(body.ids) <= 500:
        raise HTTPException(404, "Not found")
    for message_id in body.ids:
        row = db.message(message_id)
        if row is None or db.owner(row["address"]) != user["id"]:
            raise HTTPException(404, "Not found")
    db.set_label(body.ids, body.label, body.on)
    return {"ok": True}


@app.get("/api/message/{message_id}")
def message(message_id: str, user: dict | None = Depends(current_user)) -> dict:
    return mail.to_json(mail.parse(readable_message(message_id, user)["raw"]))


@app.delete("/api/message/{message_id}")
def delete_message(message_id: str, user: dict | None = Depends(current_user)) -> dict:
    readable_message(message_id, user)
    db.delete_message(message_id)
    return {"ok": True}


@app.get("/api/message/{message_id}/attachment/{index}")
def attachment(message_id: str, index: int, user: dict | None = Depends(current_user)) -> Response:
    found = mail.attachment(mail.parse(readable_message(message_id, user)["raw"]), index)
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
