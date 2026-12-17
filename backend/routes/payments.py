"""Online wallet top-ups with Razorpay (UPI, cards, netbanking), next to the staff-confirmed
cash/UPI tokens, which keep working as before.

  1. POST /api/payments/razorpay/order    the server creates a Razorpay order for the amount
  2. the wallet page opens Razorpay Checkout; the shopper pays
  3. POST /api/payments/razorpay/verify   the page sends Razorpay's signed answer; the server checks
                                          the signature and the payment with Razorpay, then credits
  4. POST /api/razorpay/webhook           Razorpay tells the server directly (payment.captured /
                                          order.paid), so the wallet is credited even if the page closed

Steps 3 and 4 can both arrive: the wallet is credited exactly once (row lock + unique payment id).
The amount always comes from the server's own order row, never from the browser.
"""
import json
import os

from flask import Blueprint, current_app, jsonify, request
from sqlalchemy.exc import IntegrityError

import razorpay_orders as rzp
from extensions import db
from models import OnlinePayment, utcnow
from routes.wallet import change_balance, parse_amount
from services import error, json_body, lock_user, login_required

bp = Blueprint("payments", __name__, url_prefix="/api")
MAX_OPEN_ORDERS = 5          # unpaid Razorpay orders one shopper may have at a time


def enabled():
    cfg = current_app.config
    if not (cfg.get("RAZORPAY_KEY_ID") and cfg.get("RAZORPAY_KEY_SECRET")):
        return False
    # razorpay_orders reads the environment; keep it in step with the app's settings
    if not (os.environ.get("RAZORPAY_KEY_ID") or "").strip():
        os.environ["RAZORPAY_KEY_ID"] = cfg["RAZORPAY_KEY_ID"]
    if not (os.environ.get("RAZORPAY_KEY_SECRET") or "").strip():
        os.environ["RAZORPAY_KEY_SECRET"] = cfg["RAZORPAY_KEY_SECRET"]
    if cfg.get("RAZORPAY_WEBHOOK_SECRET") and not (os.environ.get("RAZORPAY_WEBHOOK_SECRET") or "").strip():
        os.environ["RAZORPAY_WEBHOOK_SECRET"] = cfg["RAZORPAY_WEBHOOK_SECRET"]
    return cfg["RAZORPAY_KEY_ID"].startswith("rzp_test_") or rzp.live_allowed()


def credit(order_id, payment, source):
    """Credits the wallet for a captured payment, exactly once. Returns (row, outcome) where outcome
    is "credited", "already" or a reason it was not credited. Caller does not commit."""
    row = (OnlinePayment.query.filter_by(razorpay_order_id=order_id)
           .with_for_update().populate_existing().first())
    if row is None:
        return None, "unknown order"
    if row.status == "paid":
        return row, "already"
    # the payment must belong to this order, be for exactly the order's amount, and be captured
    if payment.get("order_id") != order_id:
        return row, "payment is for another order"
    if int(payment.get("amount") or 0) != int(round(float(row.amount) * 100)) or payment.get("currency") != "INR":
        current_app.logger.warning("Razorpay amount mismatch on %s: %s", order_id, payment)
        return row, "amount does not match the order"
    if payment.get("status") != "captured":
        return row, f"payment is {payment.get('status') or 'not captured'} yet"
    lock_user(row.user_id)
    txn = change_balance(row.user_id, row.amount, "topup", "razorpay",
                         note=f"Paid online (Razorpay {payment.get('id')})")
    row.status, row.razorpay_payment_id, row.paid_at = "paid", payment.get("id"), utcnow()
    row.credited_by, row.wallet_txn_id = source, txn.id
    return row, "credited"


@bp.get("/payments/config")
@login_required
def payments_config(user):
    """Tells the wallet page whether to show "Pay online" (only the public key id goes out)."""
    on = enabled()
    key_id = current_app.config["RAZORPAY_KEY_ID"] if on else None
    return jsonify(razorpay=on, key_id=key_id, test_mode=bool(key_id and key_id.startswith("rzp_test_")))


@bp.post("/payments/razorpay/order")
@login_required
def create_razorpay_order(user):
    if not enabled():
        return error("Online payment is not set up on this server.", 503)
    amount, problem = parse_amount(json_body().get("amount"))
    if problem:
        return error(problem, 422, fields={"amount": problem})
    if OnlinePayment.query.filter_by(user_id=user.id, status="created").count() >= MAX_OPEN_ORDERS:
        # old unpaid attempts are harmless (nothing was charged); tidy them so the shopper can retry
        OnlinePayment.query.filter_by(user_id=user.id, status="created").update({"status": "failed"})
        db.session.commit()
    try:
        order = rzp.create_order(amount, notes={"user_id": str(user.id), "purpose": "CartLess wallet top-up"})
    except rzp.RazorpayError as exc:
        current_app.logger.error("Razorpay order failed: %s", exc)
        return error("Online payment is not available right now. Pay at the counter instead.", 502)
    row = OnlinePayment(user_id=user.id, amount=amount, razorpay_order_id=order["id"], status="created")
    db.session.add(row)
    db.session.commit()
    return jsonify(order_id=order["id"], amount=order["amount"], currency=order["currency"],
                   key_id=current_app.config["RAZORPAY_KEY_ID"], name="CartLess Checkout",
                   description=f"Wallet top-up ₹{amount:,.2f}",
                   prefill={"name": user.full_name, "email": user.email}), 201


@bp.post("/payments/razorpay/verify")
@login_required
def verify_razorpay_payment(user):
    data = json_body()
    order_id = str(data.get("razorpay_order_id") or "")
    payment_id = str(data.get("razorpay_payment_id") or "")
    signature = str(data.get("razorpay_signature") or "")
    if not enabled():
        return error("Online payment is not set up on this server.", 503)
    row = OnlinePayment.query.filter_by(razorpay_order_id=order_id, user_id=user.id).first()
    if row is None:
        return error("Payment not found", 404)
    if not rzp.payment_signature_ok(order_id, payment_id, signature):
        current_app.logger.warning("Bad Razorpay signature for %s from user %s", order_id, user.id)
        return error("This payment could not be verified.", 400)
    if row.status == "paid":
        return jsonify(status="paid", already=True, payment=row.to_dict(), balance=float(user.wallet_balance or 0))
    try:
        payment = rzp.fetch_payment(payment_id)       # Razorpay's own word on the amount and status
    except rzp.RazorpayError as exc:
        current_app.logger.warning("Could not fetch Razorpay payment %s: %s", payment_id, exc)
        return jsonify(status="pending", message="Payment received. It will be added to your wallet in a moment."), 202
    row, outcome = credit(order_id, payment, "page")
    try:
        db.session.commit()
    except IntegrityError:                            # the webhook credited it at the same instant
        db.session.rollback()
        row = OnlinePayment.query.filter_by(razorpay_order_id=order_id).first()
        outcome = "already"
    if outcome in ("credited", "already"):
        db.session.refresh(user)
        return jsonify(status="paid", already=outcome == "already", payment=row.to_dict(),
                       balance=float(user.wallet_balance or 0))
    if outcome.startswith("payment is authorized") or outcome.startswith("payment is created"):
        return jsonify(status="pending", message="Payment received. It will be added to your wallet in a moment."), 202
    return error(f"Payment not added: {outcome}.", 409)


@bp.post("/razorpay/webhook")
def razorpay_webhook():
    """Razorpay calls this (Dashboard > Webhooks: payment.captured, order.paid). Signed with
    RAZORPAY_WEBHOOK_SECRET; anything unsigned or wrongly signed is refused."""
    raw = request.get_data(cache=False)
    try:
        if not rzp.webhook_signature_ok(raw, request.headers.get("X-Razorpay-Signature")):
            return error("Invalid signature", 400)
    except rzp.RazorpayError:
        current_app.logger.error("Razorpay webhook received but RAZORPAY_WEBHOOK_SECRET is not set")
        return error("Webhook secret not configured", 503)
    try:
        event = json.loads(raw or b"{}")
    except ValueError:
        return error("Invalid JSON", 400)
    name = event.get("event")
    payment = (((event.get("payload") or {}).get("payment") or {}).get("entity")) or {}
    if name not in ("payment.captured", "order.paid") or not payment.get("order_id"):
        return jsonify(ok=True, ignored=name)            # 200: Razorpay must not keep retrying
    row, outcome = credit(payment["order_id"], payment, "webhook")
    try:
        db.session.commit()
    except IntegrityError:
        db.session.rollback()
        outcome = "already"
    current_app.logger.info("Razorpay webhook %s for %s: %s", name, payment.get("order_id"), outcome)
    return jsonify(ok=True, outcome=outcome)
