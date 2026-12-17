"""Offline unit and Flask smoke tests (no MySQL server or hardware required)."""
import hashlib
import hmac
import os
import sys
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = ROOT / "backend"
PI_DIR = ROOT / "pi"

for folder in (str(BACKEND_DIR), str(PI_DIR)):
    if folder not in sys.path:
        sys.path.insert(0, folder)

# Set safe test-only values before importing backend modules so config.py
# never writes .jwt_secret or .device_key to the repository during tests.
os.environ.setdefault("JWT_SECRET", "test-only-jwt-secret-0123456789abcdef")
os.environ.setdefault("DEVICE_KEY", "test-only-device-key")
os.environ.setdefault("DB_HOST", "127.0.0.1")
os.environ.setdefault("DB_PORT", "3306")
os.environ.setdefault("DB_USER", "root")
os.environ.setdefault("DB_PASSWORD", "test-only-db-password")
os.environ.setdefault("DB_NAME", "smart_billing_test")
os.environ.setdefault("DB_CONNECT_TIMEOUT", "1")
os.environ.setdefault("RATE_LIMIT", "0")

import app as backend_app_module  # noqa: E402
import cart_agent  # noqa: E402
import models  # noqa: E402
import razorpay_orders as rzp  # noqa: E402
import services  # noqa: E402
import store  # noqa: E402


class StoreAndGstTests(unittest.TestCase):
    def test_gst_split_and_summary_exact_paisa(self):
        taxable, tax = models.gst_split(Decimal("118.00"), Decimal("18"))
        self.assertEqual((taxable, tax), (Decimal("100.00"), Decimal("18.00")))

        cgst, sgst = models.cgst_sgst(Decimal("0.05"))
        self.assertEqual((cgst, sgst), (Decimal("0.03"), Decimal("0.02")))

        summary = models.gst_summary([
            (Decimal("60.00"), Decimal("0")),
            (Decimal("118.00"), Decimal("18")),
        ])
        self.assertTrue(summary["complete"])
        self.assertEqual(summary["taxable"], 160.0)
        self.assertEqual(summary["gst"], 18.0)

    def test_store_aisles_and_default_gst_rates(self):
        self.assertEqual(store.aisle_for("Beverages"), 4)
        self.assertIsNone(store.aisle_for("Unknown"))
        self.assertEqual(store.default_gst_rate("Classmate Notebook 172 Pages", "Stationery"), 0)
        self.assertEqual(store.default_gst_rate("Coca-Cola 750 ml", "Beverages"), 40)
        # "chocolate" must not falsely match "cola"
        self.assertEqual(store.default_gst_rate("Chocolate Milk", "Beverages"), 5)


class ServicesTests(unittest.TestCase):
    def test_barcode_variants_and_checksum(self):
        self.assertEqual(services.clean_code(" 8904 0044\n00083 "), "8904004400083")
        self.assertTrue(services.gtin_check_ok("8904004400083"))
        self.assertFalse(services.gtin_check_ok("8904004400084"))

        variants = services.code_variants("012345678905")
        self.assertIn("012345678905", variants)
        self.assertIn("0012345678905", variants)
        self.assertIn("00012345678905", variants)

    def test_code_parsing(self):
        oid, sig = services.parse_bill_code("scbill-42-0123456789abcdef")
        self.assertEqual((oid, sig), (42, "0123456789abcdef"))
        self.assertEqual(services.parse_bill_code("not-a-bill"), (None, None))

        tid, tsig = services.parse_topup_code("SCTOP-9-0123456789ABCDEF")
        self.assertEqual((tid, tsig), (9, "0123456789abcdef"))
        self.assertEqual(services.parse_topup_code("T-000009"), (9, None))

    def test_dominant_color_and_distance(self):
        from PIL import Image

        with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as tmp:
            path = tmp.name
        try:
            Image.new("RGB", (40, 40), (200, 50, 60)).save(path, "JPEG")
            hex_color = services.dominant_color(path)
            self.assertRegex(hex_color, r"^#[0-9a-f]{6}$")
            self.assertLess(services.color_distance(hex_color, "#c8323c"), 10.0)
        finally:
            if os.path.exists(path):
                os.remove(path)


class RazorpayHelpersTests(unittest.TestCase):
    def test_rupees_to_paise(self):
        self.assertEqual(rzp.rupees_to_paise("10.50"), 1050)
        with self.assertRaises(rzp.RazorpayError):
            rzp.rupees_to_paise("0.50")
        with self.assertRaises(rzp.RazorpayError):
            rzp.rupees_to_paise("abc")

    def test_credentials_and_signatures(self):
        env = {
            "RAZORPAY_KEY_ID": "rzp_test_dummykey123",
            "RAZORPAY_KEY_SECRET": "dummy_secret_xyz",
            "RAZORPAY_WEBHOOK_SECRET": "dummy_wh_secret",
            "RAZORPAY_ALLOW_LIVE": "0",
        }
        with mock.patch.dict(os.environ, env, clear=False):
            self.assertEqual(rzp.test_credentials(), ("rzp_test_dummykey123", "dummy_secret_xyz"))
            sig = hmac.new(b"dummy_secret_xyz", b"order_1|pay_1", hashlib.sha256).hexdigest()
            self.assertTrue(rzp.payment_signature_ok("order_1", "pay_1", sig))
            self.assertFalse(rzp.payment_signature_ok("order_1", "pay_1", "bad"))

            body = b'{"event":"payment.captured"}'
            wh_sig = hmac.new(b"dummy_wh_secret", body, hashlib.sha256).hexdigest()
            self.assertTrue(rzp.webhook_signature_ok(body, wh_sig))

        with (
            mock.patch.dict(
                os.environ,
                {"RAZORPAY_KEY_ID": "rzp_live_blocked", "RAZORPAY_KEY_SECRET": "sec", "RAZORPAY_ALLOW_LIVE": "0"},
                clear=False,
            ),
            self.assertRaises(rzp.RazorpayError),
        ):
            rzp.test_credentials()


class FlaskSmokeTests(unittest.TestCase):
    def setUp(self):
        self.client = backend_app_module.app.test_client()

    def test_live_and_static_index(self):
        resp = self.client.get("/api/health/live")
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["ok"])

        home = self.client.get("/")
        self.assertEqual(home.status_code, 200)
        self.assertIn("Content-Security-Policy", home.headers)

    def test_auth_required_and_health_when_db_down(self):
        cart_resp = self.client.get("/api/cart")
        self.assertEqual(cart_resp.status_code, 401)
        self.assertIn("error", cart_resp.get_json())

        with mock.patch.object(backend_app_module.schema_guard, "ensure"), mock.patch.object(
            backend_app_module.db.session, "execute", side_effect=RuntimeError("db unreachable")
        ):
            health = self.client.get("/api/health")
            self.assertEqual(health.status_code, 503)
            self.assertEqual(health.get_json()["database"], "unreachable")


class PiAgentTests(unittest.TestCase):
    def test_placement_detector_platform_mode(self):
        det = cart_agent.PlacementDetector(mode="platform", min_item_g=2.0, band_g=2.0, window=3)
        events = []
        for g in (100.0, 100.2, 100.1, 100.0, 0.1, 0.0, 0.0):
            ev = det.feed(g)
            if ev:
                events.append(ev)
        self.assertEqual(events, [("placed", 100.1), ("emptied", 0.0)])

    def test_placement_detector_cart_mode(self):
        det = cart_agent.PlacementDetector(mode="cart", min_item_g=2.0, band_g=2.0, window=3)
        events = []
        for g in (50.0, 50.0, 50.0, 120.0, 120.0, 120.0, 50.0, 50.0, 50.0):
            ev = det.feed(g)
            if ev:
                events.append(ev)
        self.assertEqual(events, [("placed", 50.0), ("placed", 70.0), ("removed", 70.0)])

    def test_agent_cleanup_on_early_connect_failure(self):
        import argparse
        import configparser

        cfg = configparser.ConfigParser()
        cfg["server"] = {"url": "http://localhost:5000", "device_key": "PASTE_DEVICE_KEY_HERE"}
        args = argparse.Namespace(
            simulate=True,
            type_weight=False,
            script=None,
            sim_colour="#c8323c",
            sim_view=None,
        )
        agent = cart_agent.Agent(cfg, args)
        with self.assertRaises(SystemExit):
            agent.run()
        self.assertTrue(agent.stop.is_set())
        self.assertIsNotNone(agent.lights)


class LabelToolTests(unittest.TestCase):
    def test_catalogue_parses_48_items(self):
        tools_dir = str(ROOT / "tools")
        if tools_dir not in sys.path:
            sys.path.insert(0, tools_dir)
        try:
            import make_labels
        except ImportError as exc:
            self.skipTest(f"Optional label dependencies not installed: {exc}")
        items = make_labels.catalogue()
        self.assertEqual(len(items), 48)
        self.assertTrue(all({"category", "name", "code"} <= set(row) for row in items))


if __name__ == "__main__":
    unittest.main()
