"""Rate limits, client IPs, reserved names and response headers."""

import os
import threading
import time
from collections import deque

from fastapi import HTTPException, Request

# Which header holds the real client IP. Only set it when every request passes through that proxy,
# or clients can fake their IP: "cf-connecting-ip" behind Cloudflare Tunnel, "x-forwarded-for" behind Caddy.
CLIENT_IP_HEADER = os.environ.get("CLIENT_IP_HEADER", "").strip().lower()

# Mailbox names nobody can take. Certificate authorities and providers send domain verification mail to
# several of these, so whoever holds them could prove they own the domain.
RESERVED_NAMES = {
    "abuse", "admin", "administrator", "billing", "contact", "dmarc", "help", "hostmaster", "info",
    "mailer-daemon", "noc", "no-reply", "noreply", "postmaster", "root", "sales", "security", "ssl-admin",
    "ssladmin", "ssladministrator", "support", "sysadmin", "webmaster", "www",
} | {n.strip().lower() for n in os.environ.get("RESERVED_NAMES", "").split(",") if n.strip()}

# Sent on every response. The page loads its own scripts only, and the Manrope font from Google Fonts.
SECURITY_HEADERS = {
    "Content-Security-Policy": (
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
        "font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-src 'self'; "
        "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    ),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Cross-Origin-Opener-Policy": "same-origin",
}


def client_ip(request: Request) -> str:
    if CLIENT_IP_HEADER:
        value = request.headers.get(CLIENT_IP_HEADER, "")
        # With several proxies, the last entry is the one our own proxy added.
        if value:
            return value.split(",")[-1].strip()
    return request.client.host if request.client else "unknown"


class RateLimiter:
    """Sliding-window counters in memory. Fine for the single uvicorn worker this app runs with."""

    def __init__(self) -> None:
        self._hits: dict[tuple[str, str], deque[float]] = {}
        self._lock = threading.Lock()

    def hit(self, bucket: str, key: str, limit: int, window_s: float) -> float:
        """Counts one request. Returns 0 if allowed, else the seconds until the next one is."""
        now = time.monotonic()
        with self._lock:
            if len(self._hits) > 100_000:  # Bound memory: drop keys with no recent hits.
                self._hits = {k: q for k, q in self._hits.items() if q and q[-1] > now - 3600}
            q = self._hits.setdefault((bucket, key), deque())
            while q and q[0] <= now - window_s:
                q.popleft()
            if len(q) >= limit:
                return q[0] + window_s - now
            q.append(now)
            return 0


limiter = RateLimiter()


def rate_limit(bucket: str, key: str, limit: int, window_s: float) -> None:
    wait = limiter.hit(bucket, key, limit, window_s)
    if wait:
        raise HTTPException(429, "Too many requests. Try again later.", headers={"Retry-After": str(int(wait) + 1)})


def same_origin(request: Request) -> bool:
    """Browsers send Origin on cross-site writes. Requests without it (curl, the Email Worker) pass."""
    origin = request.headers.get("origin")
    if not origin:
        return True
    host = request.headers.get("host", "")
    return origin.split("://", 1)[-1].rstrip("/") == host
