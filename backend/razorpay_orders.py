"""Razorpay Orders API (TEST mode) for CartLess Checkout.

Creates Razorpay orders server-side, e.g. a Rs 1 test order. An order is only a request for
payment: creating one charges nothing. The shopper pays it later through Razorpay Checkout.

Keys come from the environment (backend/.env or the Render settings), never from the code:
    RAZORPAY_KEY_ID=rzp_test_xxxxxxxxxxxxxx
    RAZORPAY_KEY_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx

Run from the backend folder:
    python razorpay_orders.py                    one Rs 1 test order
    python razorpay_orders.py --amount 10        one Rs 10 test order
    python razorpay_orders.py --count 3          three Rs 1 test orders
    python razorpay_orders.py --fetch order_XYZ  show an order's status

Only TEST keys (rzp_test_...) are accepted, so a mistake can never create live orders.
"""
import argparse
import hashlib
import hmac
import json
import os
import secrets
import sys
import time
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

import requests

import config  # noqa: F401  (loads backend/.env into the environment)

# RAZORPAY_API_BASE exists only so tests can point at a local stand-in; never set it in production.
API_BASE = (os.getenv("RAZORPAY_API_BASE") or "https://api.razorpay.com/v1").rstrip("/")
MIN_PAISE = 100               # Razorpay's minimum order: Rs 1
MAX_PAISE = 50_000_000        # Razorpay's maximum order: Rs 5,00,000
TIMEOUT_SEC = 20


class RazorpayError(Exception):
    """A refused or failed request, with Razorpay's own explanation when it gave one."""

    def __init__(self, message, status=None, details=None):
        super().__init__(message)
        self.status = status
        self.details = details or {}


def live_allowed():
    """Live keys move real money. They are refused unless RAZORPAY_ALLOW_LIVE=1 is set on purpose."""
    return (os.getenv("RAZORPAY_ALLOW_LIVE") or "").strip() == "1"


def test_credentials():
    """(key_id, key_secret) from the environment. Refuses missing keys, and live keys unless allowed."""
    key_id = (os.getenv("RAZORPAY_KEY_ID") or "").strip()
    key_secret = (os.getenv("RAZORPAY_KEY_SECRET") or "").strip()
    if not key_id or not key_secret:
        raise RazorpayError("Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET (backend/.env or the Render "
                            "Environment). Get them from Razorpay Dashboard > Test Mode > API Keys.")
    if not key_id.startswith("rzp_test_") and not live_allowed():
        raise RazorpayError("RAZORPAY_KEY_ID is not a TEST key (it must start with rzp_test_). "
                            "Live keys need RAZORPAY_ALLOW_LIVE=1, set on purpose.")
    return key_id, key_secret


def rupees_to_paise(amount):
    """Rs 1 -> 100. Accepts '1', 1, 1.5 or '10.25'; refuses anything outside Razorpay's limits."""
    try:
        paise = int((Decimal(str(amount).strip()) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    except (InvalidOperation, ValueError) as exc:
        raise RazorpayError(f"Amount must be a number of rupees, not {amount!r}") from exc
    if not MIN_PAISE <= paise <= MAX_PAISE:
        raise RazorpayError(f"Amount must be between Rs {MIN_PAISE / 100:.0f} and Rs {MAX_PAISE / 100:,.0f}")
    return paise


def _request(method, path, **kwargs):
    key_id, key_secret = test_credentials()
    try:
        response = requests.request(method, API_BASE + path, auth=(key_id, key_secret),
                                    timeout=TIMEOUT_SEC, **kwargs)
    except requests.RequestException as exc:
        raise RazorpayError(f"Could not reach Razorpay: {exc}") from exc
    try:
        data = response.json()
    except ValueError:
        data = {}
    if response.status_code >= 400:
        err = data.get("error") or {}
        reason = err.get("description") or response.reason or "request refused"
        if response.status_code == 401:
            reason = "Authentication failed: check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET (" + reason + ")"
        raise RazorpayError(f"Razorpay answered {response.status_code}: {reason}",
                            status=response.status_code, details=err)
    return data


def create_order(amount_rupees=1, receipt=None, notes=None, currency="INR"):
    """Creates one order and returns Razorpay's order entity (id 'order_...', status 'created').

    receipt: your own reference (max 40 characters); a unique one is made if not given.
    notes:   up to 15 key/value pairs stored with the order."""
    receipt = receipt or f"cartless-test-{int(time.time())}-{secrets.token_hex(4)}"   # 33 chars, unique
    if len(receipt) > 40:
        raise RazorpayError("receipt must be 40 characters or fewer")
    payload = {
        "amount": rupees_to_paise(amount_rupees),
        "currency": currency,
        "receipt": receipt,
        "notes": notes or {"purpose": "CartLess Checkout test order"},
    }
    return _request("POST", "/orders", json=payload)


def fetch_order(order_id):
    """Current state of an order: 'created', 'attempted' or 'paid', with amount_paid / amount_due."""
    if not str(order_id).startswith("order_"):
        raise RazorpayError("Order ids look like order_XXXXXXXXXXXXXX")
    return _request("GET", f"/orders/{order_id}")


def fetch_payment(payment_id):
    """A payment's current state: status 'authorized' / 'captured' / 'failed', amount, order_id."""
    if not str(payment_id).startswith("pay_"):
        raise RazorpayError("Payment ids look like pay_XXXXXXXXXXXXXX")
    return _request("GET", f"/payments/{payment_id}")


def _hmac_hex(secret, message):
    return hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()


def payment_signature_ok(order_id, payment_id, signature):
    """Checkout's success answer is signed: HMAC-SHA256 of "order_id|payment_id" with the key secret.
    Without this check anyone could claim "I paid" and get wallet money."""
    _, key_secret = test_credentials()
    expected = _hmac_hex(key_secret, f"{order_id}|{payment_id}".encode())
    return hmac.compare_digest(expected, str(signature or ""))


def webhook_signature_ok(raw_body, signature):
    """Razorpay signs each webhook: HMAC-SHA256 of the raw request body with the webhook secret
    (RAZORPAY_WEBHOOK_SECRET, the one typed in Dashboard > Webhooks)."""
    secret = (os.getenv("RAZORPAY_WEBHOOK_SECRET") or "").strip()
    if not secret:
        raise RazorpayError("RAZORPAY_WEBHOOK_SECRET is not set")
    return hmac.compare_digest(_hmac_hex(secret, raw_body), str(signature or ""))


def _summary(order):
    return (f"{order.get('id')}  status={order.get('status')}  "
            f"amount=Rs {order.get('amount', 0) / 100:.2f} {order.get('currency', '')}  "
            f"paid=Rs {order.get('amount_paid', 0) / 100:.2f}  due=Rs {order.get('amount_due', 0) / 100:.2f}  "
            f"receipt={order.get('receipt')}")


def main(argv=None):
    parser = argparse.ArgumentParser(description="Create Razorpay TEST orders for CartLess Checkout.")
    parser.add_argument("--amount", default="1", help="amount in rupees (default 1)")
    parser.add_argument("--count", type=int, default=1, help="how many orders to create (1-20, default 1)")
    parser.add_argument("--receipt", help="your own receipt reference (only with --count 1)")
    parser.add_argument("--fetch", metavar="ORDER_ID", help="show the status of an existing order instead")
    parser.add_argument("--json", action="store_true", help="print Razorpay's full JSON answer")
    args = parser.parse_args(argv)

    try:
        if args.fetch:
            order = fetch_order(args.fetch)
            print(json.dumps(order, indent=2) if args.json else _summary(order))
            return 0
        if not 1 <= args.count <= 20:
            raise RazorpayError("--count must be between 1 and 20")
        if args.receipt and args.count > 1:
            raise RazorpayError("--receipt can only be used with --count 1 (receipts should be unique)")
        for _ in range(args.count):
            order = create_order(args.amount, receipt=args.receipt)
            print(json.dumps(order, indent=2) if args.json else "Created " + _summary(order))
        return 0
    except RazorpayError as exc:
        print("Error:", exc, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
