"""Afdian (爱发电): the open API's order queries and the webhook's signature.

Atlas' supporters pay on Afdian (afdian.com), which takes WeChat Pay and Alipay. Afdian sends us
each paid order as a webhook and answers order queries through its open API; services/supporters.py
turns the orders into supporter keys. The creator's user id and API token come from Afdian's
developer page (dashboard/dev) and live only in .env (AFDIAN_USER_ID, AFDIAN_TOKEN); unset, nothing
here is asked and payments are off.

API requests are signed with the token: sign = md5(token + "params" + params + "ts" + ts +
"user_id" + user_id), lowercase hex, params the JSON string of the call's own parameters, ts in
seconds (Afdian allows an hour's drift). Every answer is {ec, em, data}, ec 200 when it worked.

The webhook carries data.sign: Afdian's RSA signature (PKCS#1 v1.5, SHA-256, base64) over the
order's out_trade_no, user_id, plan_id and total_amount joined with nothing between, checked here
against Afdian's published public key. It doesn't cover the order's other fields (month,
custom_order_id), so the webhook is only ever a hint: the order itself is always read back from
query-order before it counts.
"""

import base64
import hashlib
import hmac
import json
import logging
import os
import time
import urllib.error
import urllib.request

_logger = logging.getLogger(__name__)

API_BASE = "https://afdian.com/api/open"
TIMEOUT_SECONDS = 15
AFDIAN_USER_ID = os.environ.get("AFDIAN_USER_ID", "").strip()
AFDIAN_TOKEN = os.environ.get("AFDIAN_TOKEN", "").strip()

# The creator's Afdian page and the plan's monthly price in yuan, for the page to show: optional,
# and apart from payments, so the page still links to Afdian where the API isn't set up
_page = os.environ.get("AFDIAN_PAGE_URL", "").strip()
PAGE_URL = _page if _page.startswith("https://afdian.com/") else ""


def _price(raw: str) -> str:
    """The price as the page shows it ("8", "7.5"), or "" when unset or not a sane amount."""
    try:
        value = float(raw)
    except ValueError:
        return ""
    if not 0 < value < 10000:
        return ""
    return f"{value:.2f}".rstrip("0").rstrip(".")


MONTHLY_PRICE = _price(os.environ.get("AFDIAN_PRICE", "").strip())
# Status of a paid order, the only kind Afdian sends
PAID = 2

# Afdian's webhook signing key, as its "Webhook 与 API 文档" publishes it:
# -----BEGIN PUBLIC KEY-----
# MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwwdaCg1Bt+UKZKs0R54y
# lYnuANma49IpgoOwNmk3a0rhg/PQuhUJ0EOZSowIC44l0K3+fqGns3Ygi4AfmEfS
# 4EKbdk1ahSxu7Zkp2rHMt+R9GarQFQkwSS/5x1dYiHNVMiR8oIXDgjmvxuNes2Cr
# 8fw9dEF0xNBKdkKgG2qAawcN1nZrdyaKWtPVT9m2Hl0ddOO9thZmVLFOb9NVzgYf
# jEgI+KWX6aY19Ka/ghv/L4t1IXmz9pctablN5S0CRWpJW3Cn0k6zSXgjVdKm4uN7
# jRlgSRaf/Ind46vMCm3N2sgwxu/g3bnooW+db0iLo13zzuvyn727Q3UDQ0MmZcEW
# MQIDAQAB
# -----END PUBLIC KEY-----
# kept as its modulus and exponent, so checking it needs no crypto library
_RSA_N = int(
    "c3075a0a0d41b7e50a64ab34479e329589ee00d99ae3d2298283b03669376b4ae183f3d0ba1509d043994a8c080b8e25"
    "d0adfe7ea1a7b376208b801f9847d2e0429b764d5a852c6eed9929dab1ccb7e47d19aad0150930492ff9c75758887355"
    "32247ca085c38239afc6e35eb360abf1fc3d744174c4d04a7642a01b6a806b070dd6766b77268a5ad3d54fd9b61e5d1d"
    "74e3bdb6166654b14e6fd355ce061f8c4808f8a597e9a635f4a6bf821bff2f8b752179b3f6972d69b94de52d02456a49"
    "5b70a7d24eb349782355d2a6e2e37b8d196049169ffc89dde3abcc0a6dcddac830c6efe0ddb9e8a16f9d6f488ba35df3"
    "ceebf29fbdbb43750343432665c11631",
    16,
)
_RSA_E = 65537
# DER of SHA-256's DigestInfo up to the digest itself (RFC 8017, 9.2)
_SHA256_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")


class AfdianError(Exception):
    """Afdian couldn't be asked, or answered with an error."""


def configured() -> bool:
    return bool(AFDIAN_USER_ID and AFDIAN_TOKEN)


def sign_request(token: str, user_id: str, params: str, ts: int) -> str:
    return hashlib.md5(f"{token}params{params}ts{ts}user_id{user_id}".encode()).hexdigest()


def verify_webhook(order: dict, sign: str, n: int = _RSA_N, e: int = _RSA_E) -> bool:
    """Whether sign is Afdian's signature over this order. We build the whole padded block we
    expect and compare it byte for byte, rather than parsing the one we got, so a forged padding
    can't slip through."""
    if not isinstance(order, dict) or not isinstance(sign, str) or not sign:
        return False
    parts = [order.get(k) for k in ("out_trade_no", "user_id", "plan_id", "total_amount")]
    if not all(isinstance(p, str) for p in parts):
        return False
    try:
        signature = int.from_bytes(base64.b64decode(sign, validate=True), "big")
    except (ValueError, TypeError):
        return False
    if signature >= n:
        return False
    size = (n.bit_length() + 7) // 8
    block = pow(signature, e, n).to_bytes(size, "big")
    digest_info = _SHA256_PREFIX + hashlib.sha256("".join(parts).encode()).digest()
    expected = b"\x00\x01" + b"\xff" * (size - 3 - len(digest_info)) + b"\x00" + digest_info
    return hmac.compare_digest(block, expected)


def _call(path: str, params: dict) -> dict:
    if not configured():
        raise AfdianError("not configured")
    body_params = json.dumps(params, separators=(",", ":"))
    ts = int(time.time())
    payload = {
        "user_id": AFDIAN_USER_ID,
        "params": body_params,
        "ts": ts,
        "sign": sign_request(AFDIAN_TOKEN, AFDIAN_USER_ID, body_params, ts),
    }
    req = urllib.request.Request(
        API_BASE + path,
        json.dumps(payload).encode(),
        {"Content-Type": "application/json", "User-Agent": "Atlas"},
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_SECONDS) as r:
            answer = json.loads(r.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        raise AfdianError(f"{path}: {exc}") from exc
    if not isinstance(answer, dict):
        raise AfdianError(f"{path}: answer isn't an object")
    if answer.get("ec") != 200:
        # em says why; the token never appears in an answer
        raise AfdianError(f"{path}: ec {answer.get('ec')} {answer.get('em', '')}")
    data = answer.get("data") or {}
    if not isinstance(data, dict):
        raise AfdianError(f"{path}: data isn't an object")
    return data


def _orders(data: dict) -> list[dict]:
    found = data.get("list") or []
    if not isinstance(found, list):
        raise AfdianError("/query-order: list isn't a list")
    return [o for o in found if isinstance(o, dict)]


def query_orders(out_trade_nos: list[str]) -> list[dict]:
    """These orders as Afdian has them (missing ones are left out)."""
    if not out_trade_nos:
        return []
    return _orders(_call("/query-order", {"out_trade_no": ",".join(out_trade_nos)}))


def recent_orders(page: int = 1, per_page: int = 100) -> tuple[list[dict], int]:
    """One page of orders, newest first, and how many pages there are."""
    data = _call("/query-order", {"page": page, "per_page": per_page})
    try:
        pages = int(data.get("total_page") or 1)
    except (TypeError, ValueError):
        raise AfdianError("/query-order: total_page isn't a number")
    return _orders(data), pages


def order_link(plan_id: str, custom_order_id: str, months: int) -> str:
    """Afdian's order page for this plan, carrying our claim's id back to us in the order."""
    from urllib.parse import urlencode

    query = {"plan_id": plan_id, "product_type": 0, "month": months, "custom_order_id": custom_order_id}
    return "https://afdian.com/order/create?" + urlencode(query)
