import asyncio
import hashlib
import hmac
import logging
import os
import re
import secrets
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote

import bcrypt
import jwt
from aiosmtpd.controller import Controller
from fastapi import Cookie, Depends, FastAPI, Header, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import db, mail
from .security import RESERVED_NAMES, SECURITY_HEADERS, client_ip, limiter, rate_limit, same_origin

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
MAX_JSON_SIZE = 64 * 1024
MAX_ADDRESSES_PER_ACCOUNT = 100
SESSION_DAYS = 30
GUEST_DAYS = 30
NAME_RE = re.compile(r"^[a-z0-9._-]{1,64}$")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{32,64}$")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
# Checked against when the email is unknown, so a wrong email takes as long as a wrong password.
DUMMY_HASH = bcrypt.hashpw(b"dummy-password", bcrypt.gensalt())


class MailHandler:
    async def handle_RCPT(self, server, session, envelope, address, rcpt_options):
        # Accept only our own domain, so the server is never used as a relay.
        if not is_ours(address):
            log.info("SMTP refused recipient %s from %s", address, session.peer[0])
            return "550 5.7.1 Relaying denied"
        if not await asyncio.to_thread(db.accepts_mail, address):
            log.info("SMTP refused unused address %s", address)
            return "550 5.1.1 No such mailbox"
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
            deleted = await asyncio.to_thread(db.delete_expired)
            if deleted:
                log.info("Deleted %d messages of expired guest addresses", deleted)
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


# No /docs, /redoc or /openapi.json: the API is for this app's own page.
app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def guard(request: Request, call_next):
    path = request.url.path
    if path.startswith("/api/") and path != "/api/ingest":
        if request.method not in ("GET", "HEAD", "OPTIONS") and not same_origin(request):
            log.warning("Cross-site %s %s from %s refused", request.method, path, client_ip(request))
            return JSONResponse({"detail": "Cross-site request refused"}, status_code=403)
        if content_length(request) > MAX_JSON_SIZE:
            return JSONResponse({"detail": "Request too large"}, status_code=413)
        # The page polls every 5 seconds, which is 12 a minute. This leaves plenty of room for clicks.
        wait = limiter.hit("api", client_ip(request), 300, 60)
        if wait:
            return JSONResponse({"detail": "Too many requests. Try again later."}, status_code=429,
                                headers={"Retry-After": str(int(wait) + 1)})
    response = await call_next(request)
    for name, value in SECURITY_HEADERS.items():
        response.headers.setdefault(name, value)
    if request.headers.get("x-forwarded-proto", request.url.scheme) == "https":
        response.headers.setdefault("Strict-Transport-Security", "max-age=31536000")
    if path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


def content_length(request: Request) -> int:
    try:
        return int(request.headers.get("content-length") or 0)
    except ValueError:
        return MAX_SIZE + 1  # Malformed: treat as too large.


def is_https(request: Request) -> bool:
    return request.headers.get("x-forwarded-proto", request.url.scheme) == "https"


# Who is asking: a signed-in user, a guest browser, or both (a user keeps their guest cookie)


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


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def guest_hash(guest: str = Cookie("")) -> str | None:
    """Hash of the browser's guest cookie. Only the hash is stored, so a database leak can't be replayed."""
    return hash_token(guest) if TOKEN_RE.match(guest) else None


@dataclass
class Viewer:
    user: dict | None
    guest: str | None


def viewer(user: dict | None = Depends(current_user), guest: str | None = Depends(guest_hash)) -> Viewer:
    return Viewer(user, guest)


def start_session(user: dict, request: Request, response: Response) -> dict:
    expires = int(time.time()) + SESSION_DAYS * 86400
    sid = db.create_session(user["id"], expires * 1000, client_ip(request), request.headers.get("user-agent"))
    token = jwt.encode({"sub": user["id"], "sid": sid, "exp": expires}, JWT_SECRET, algorithm="HS256")
    response.set_cookie(
        "session", token, max_age=SESSION_DAYS * 86400, httponly=True, samesite="lax", secure=is_https(request)
    )
    return {"id": user["id"], "email": user["email"]}


# Accounts


class Credentials(BaseModel):
    email: str
    password: str


@app.post("/api/auth/signup")
def signup(body: Credentials, request: Request, response: Response) -> dict:
    rate_limit("signup", client_ip(request), 5, 3600)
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
    email = body.email.strip().lower()[:254]
    # Per IP stops one client guessing many accounts. Per email stops many clients guessing one account.
    rate_limit("login-ip", client_ip(request), 20, 900)
    rate_limit("login-email", email, 10, 900)
    password = body.password.encode()
    user = db.user_by_email(email)
    stored = user["password_hash"].encode() if user else DUMMY_HASH
    if not (len(password) <= 72 and bcrypt.checkpw(password, stored) and user):
        log.warning("Failed sign-in for %s from %s", email, client_ip(request))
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


def valid_address(raw: str) -> str:
    address = raw.strip().lower()
    name, _, domain = address.partition("@")
    if domain != DOMAIN or not NAME_RE.match(name):
        raise HTTPException(400, "Use only letters, numbers, dot, dash or underscore")
    if name in RESERVED_NAMES:
        raise HTTPException(400, "This name is reserved. Pick another one.")
    return address


@app.post("/api/guest/addresses")
def guest_address(body: AddressBody, request: Request, response: Response, guest: str = Cookie("")) -> dict:
    """Gives this browser a guest address. Only this browser can read it until it expires."""
    address = valid_address(body.address)
    rate_limit("guest-address", client_ip(request), 30, 3600)
    if not TOKEN_RE.match(guest):
        guest = secrets.token_urlsafe(32)
    # Refreshed on every new address, so an active guest keeps the same cookie.
    response.set_cookie(
        "guest", guest, max_age=GUEST_DAYS * 86400, httponly=True, samesite="lax", secure=is_https(request)
    )
    held = db.claim_guest(address, hash_token(guest), TTL_MS)
    if not held:
        raise HTTPException(409, "This address is in use. Pick another name.")
    return held


@app.get("/api/addresses")
def my_addresses(user: dict = Depends(require_user)) -> list[dict]:
    return db.addresses(user["id"])


@app.post("/api/addresses")
def claim_address(body: AddressBody, request: Request, who: Viewer = Depends(viewer)) -> dict:
    """Saves an address to the account: a free one, or the guest address this browser holds."""
    if not who.user:
        raise HTTPException(401, "Sign in first")
    address = valid_address(body.address)
    rate_limit("claim", who.user["id"], 60, 3600)
    if db.owner(address) != who.user["id"] and db.address_count(who.user["id"]) >= MAX_ADDRESSES_PER_ACCOUNT:
        raise HTTPException(400, f"An account can have up to {MAX_ADDRESSES_PER_ACCOUNT} addresses")
    if not db.claim(address, who.user["id"], who.guest):
        raise HTTPException(409, "This address is in use. Pick another name.")
    log.info("User %s saved address %s from %s", who.user["email"], address, client_ip(request))
    return {"ok": True}


@app.delete("/api/addresses/{address}")
def delete_address(address: str, user: dict = Depends(require_user)) -> dict:
    if not db.delete_address(address.lower(), user["id"]):
        raise HTTPException(404, "Not found")
    log.info("User %s deleted address %s", user["email"], address.lower())
    return {"ok": True}


# Mail


def can_read(address: str, who: Viewer) -> bool:
    """Saved addresses: only their account. Guest addresses: only the browser that holds them."""
    owner = db.owner(address)
    if owner is not None:
        return who.user is not None and owner == who.user["id"]
    holder = db.guest_holder(address)
    return holder is not None and who.guest is not None and hmac.compare_digest(holder, who.guest)


def readable_message(message_id: str, who: Viewer):
    row = db.message(message_id)
    if row is None or not can_read(row["address"], who):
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
    if content_length(request) > MAX_SIZE:
        raise HTTPException(413, "Message too large")
    if not await asyncio.to_thread(db.accepts_mail, x_rcpt_to):
        log.info("Ingest refused unused address %s", x_rcpt_to)
        raise HTTPException(404, "No such mailbox")
    raw = await request.body()
    if len(raw) > MAX_SIZE:
        log.info("Ingest refused %d bytes for %s: too large", len(raw), x_rcpt_to)
        raise HTTPException(413, "Message too large")
    await asyncio.to_thread(store, [x_rcpt_to], x_mail_from, raw)
    return {"ok": True}


@app.get("/api/inbox/{address}")
def inbox(address: str, who: Viewer = Depends(viewer)) -> list[dict]:
    if not can_read(address, who):
        raise HTTPException(403, "This address isn't yours")
    return db.inbox(address, who.user["id"] if who.user else None)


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
    if len(db.labels(user["id"])) >= 200:
        raise HTTPException(400, "An account can have up to 200 labels")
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
    found = db.message_addresses(body.ids)
    mine = {a["address"] for a in db.addresses(user["id"])}
    if any(found.get(message_id) not in mine for message_id in body.ids):
        raise HTTPException(404, "Not found")
    db.set_label(body.ids, body.label, body.on)
    return {"ok": True}


@app.get("/api/message/{message_id}")
def message(message_id: str, who: Viewer = Depends(viewer)) -> dict:
    return mail.to_json(mail.parse(readable_message(message_id, who)["raw"]))


@app.delete("/api/message/{message_id}")
def delete_message(message_id: str, who: Viewer = Depends(viewer)) -> dict:
    readable_message(message_id, who)
    db.delete_message(message_id)
    return {"ok": True}


@app.get("/api/message/{message_id}/attachment/{index}")
def attachment(message_id: str, index: int, who: Viewer = Depends(viewer)) -> Response:
    found = mail.attachment(mail.parse(readable_message(message_id, who)["raw"]), index)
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
