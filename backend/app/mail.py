"""Parse raw emails with the standard library."""

import html
import re
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser
from email.utils import parseaddr, parsedate_to_datetime


def parse(raw: bytes) -> EmailMessage:
    return BytesParser(policy=policy.default).parsebytes(raw)  # type: ignore[return-value]


def sender_and_subject(msg: EmailMessage) -> tuple[str, str]:
    _, address = parseaddr(str(msg.get("from", "")))
    return address, str(msg.get("subject", ""))[:500]


def attachments(msg: EmailMessage) -> list[EmailMessage]:
    return [p for p in msg.walk() if not p.is_multipart() and p.get_content_disposition() == "attachment"]


def attachment(msg: EmailMessage, index: int) -> tuple[str | None, bytes] | None:
    parts = attachments(msg)
    if not 0 <= index < len(parts):
        return None
    return parts[index].get_filename(), parts[index].get_payload(decode=True) or b""


def to_json(msg: EmailMessage) -> dict:
    name, address = parseaddr(str(msg.get("from", "")))
    return {
        "from": {"name": name, "address": address},
        "subject": str(msg.get("subject", "")),
        "date": _date(msg),
        "text": _body(msg, "plain"),
        "html": _body(msg, "html"),
        "attachments": [
            {"filename": p.get_filename(), "size": len(p.get_payload(decode=True) or b"")}
            for p in attachments(msg)
        ],
    }


def snippet(msg: EmailMessage) -> str:
    """First 200 characters of the body as plain text, for the list preview."""
    text = _body(msg, "plain")
    if text is None:
        text = re.sub(r"(?is)<(style|script|head)\b.*?</\1>|<[^>]+>", " ", _body(msg, "html") or "")
        text = html.unescape(text)
    return " ".join(text.split())[:200]


def _body(msg: EmailMessage, kind: str) -> str | None:
    part = msg.get_body(preferencelist=(kind,))
    if part is None:
        return None
    try:
        return part.get_content()
    except (LookupError, ValueError):  # unknown charset or broken encoding
        return (part.get_payload(decode=True) or b"").decode("utf-8", "replace")


def _date(msg: EmailMessage) -> str | None:
    try:
        return parsedate_to_datetime(str(msg["date"])).isoformat()
    except (TypeError, ValueError):
        return None
