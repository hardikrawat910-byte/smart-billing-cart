"""Entry point:  python app.py   ->  http://127.0.0.1:5000  (serves the API and the website)."""
import hashlib
import mimetypes
import os
import re
import threading
import time

from flask import Flask, Response, jsonify, request, send_from_directory
from flask_compress import Compress
from flask_cors import CORS
from flask_jwt_extended import get_jwt_identity, verify_jwt_in_request
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, OperationalError
from werkzeug.exceptions import HTTPException
from werkzeug.middleware.proxy_fix import ProxyFix

from config import APP_VERSION, Config
from extensions import db, jwt
from routes import register_blueprints
from security import add_security_headers, rate_limiter
from services import hardware_mode, to_int

# Some Windows PCs map .js to text/plain in the registry, which can stop the pages' scripts.
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("font/woff2", ".woff2")
mimetypes.add_type("application/manifest+json", ".webmanifest")   # "install as app"


@jwt.unauthorized_loader
def _missing_token(_reason):
    return jsonify(error="Please log in to continue"), 401


@jwt.invalid_token_loader
def _invalid_token(_reason):
    return jsonify(error="Your session is invalid. Please log in again."), 401


@jwt.expired_token_loader
def _expired_token(_header, _payload):
    return jsonify(error="Your session expired. Please log in again."), 401


DB_DOWN_MESSAGE = "The shop's database is not answering right now. Please try again in a minute."
# MySQL error numbers that mean "busy" (lock wait timeout, deadlock) rather than "unreachable"
DB_BUSY_CODES = {1205, 1213}


def _safe_rollback():
    try:
        db.session.rollback()
    except Exception:
        pass


def _proxy_hops():
    hops = to_int(os.getenv("PROXY_HOPS"), 1)
    return max(0, 1 if hops is None else hops)


def _wait_text(seconds):
    """'45 seconds' or '12 minutes' for the 'too many requests' messages."""
    seconds = int(seconds)
    if seconds < 60:
        return f"{seconds} second{'s' if seconds != 1 else ''}"
    minutes = -(-seconds // 60)
    return f"{minutes} minute{'s' if minutes != 1 else ''}"


class SchemaGuard:
    """Makes sure the tables, new columns, admin account and catalogue exist (seed.py's job) before
    the API uses the database. On Render the start command runs seed.py first, but if MySQL was not
    reachable at that moment the web server still starts, and this finishes the job as soon as the
    database answers (tried at most every RETRY_SEC, never by two requests at once)."""
    RETRY_SEC = 15

    def __init__(self):
        self.ready = False
        self._last_try = 0.0
        self._lock = threading.Lock()

    def ensure(self, app):
        if self.ready or time.monotonic() - self._last_try < self.RETRY_SEC:
            return
        if not self._lock.acquire(blocking=False):
            return
        try:
            if self.ready:
                return
            self._last_try = time.monotonic()
            from seed import prepare_database
            prepare_database(app, quiet=True)
            self.ready = True
            app.logger.info("Database checked and ready.")
        except Exception as exc:                      # MySQL down: the request gets a clear 503 below
            app.logger.warning("Database not ready yet: %s", exc)
        finally:
            self._lock.release()


schema_guard = SchemaGuard()


def _asset_versions(frontend):
    """Short content hash of every static file, so pages always link the current version
    (style.css?v=<hash>): a changed file gets a new link and browsers can't keep the old one."""
    versions = {}
    for root, _dirs, files in os.walk(frontend):
        for name in files:
            if name.endswith((".css", ".js", ".svg", ".png", ".ico", ".woff2")):
                path = os.path.join(root, name)
                with open(path, "rb") as fh:
                    digest = hashlib.sha1(fh.read()).hexdigest()[:10]
                versions[os.path.relpath(path, frontend).replace(os.sep, "/")] = digest
    return versions


ASSET_LINK_RE = re.compile(r'(\b(?:href|src)=")(/?)([\w./-]+\.(?:css|js|svg|png|ico|woff2))(?:\?v=[^"#]*)?(")')


def create_app():
    app = Flask(__name__, static_folder=None)
    app.config.from_object(Config)
    os.makedirs(app.config["UPLOAD_DIR"], exist_ok=True)
    # Online hosts (Render) sit behind a proxy: trust its X-Forwarded-For / -Proto headers,
    # so the real visitor IP (login lockout) and https (security headers) are known.
    # PROXY_HOPS = how many proxies sit in front of the app (Render: 1). Check it once the site is live:
    # Admin > Hardware shows "Your address as the server sees it" (GET /api/admin/system).
    hops = _proxy_hops()
    if hops:
        app.wsgi_app = ProxyFix(app.wsgi_app, x_for=hops, x_proto=hops, x_host=hops)

    # JWT travels in the Authorization header (no cookies), so "*" is safe for local dev.
    # The site calls its own API (same address, no CORS needed). Only VS Code Live Server (port 5500)
    # serves the pages from elsewhere; CORS_ORIGINS can add more, comma separated.
    extra = [o.strip() for o in os.getenv("CORS_ORIGINS", "").split(",") if o.strip()]
    CORS(app, resources={r"/api/*": {"origins": ["http://127.0.0.1:5500", "http://localhost:5500", *extra]}})
    db.init_app(app)
    jwt.init_app(app)
    register_blueprints(app)
    app.after_request(add_security_headers)
    # gzip/brotli: the scanner library goes from 375 KB to about 100 KB on the wire
    app.config.setdefault("COMPRESS_MIMETYPES", ["text/html", "text/css", "application/javascript",
                                                  "text/javascript", "application/json", "image/svg+xml",
                                                  "application/manifest+json", "text/csv"])
    app.config.setdefault("COMPRESS_MIN_SIZE", 1024)
    app.config.setdefault("COMPRESS_ALGORITHM", ["br", "gzip", "deflate"])
    app.config.setdefault("COMPRESS_ALGORITHM_STREAMING", ["br", "gzip", "deflate"])   # files are streamed
    Compress(app)

    @app.before_request
    def limit_api_rate():
        if not request.path.startswith("/api/") or request.path.startswith("/api/health"):
            return None
        identity = None
        try:
            verify_jwt_in_request(optional=True)
            identity = get_jwt_identity()
        except Exception:                     # bad or expired token: the route itself will say so
            pass
        wait = rate_limiter.check(f"user:{identity}" if identity else None)
        if not wait:
            return None
        response = jsonify(error=f"Too many requests. Please wait {_wait_text(wait)} and try again.")
        response.status_code = 429
        response.headers["Retry-After"] = str(wait)
        return response

    @app.before_request
    def database_ready():
        if request.path.startswith("/api/") and not request.path.startswith("/api/health"):
            schema_guard.ensure(app)
        return None

    @app.get("/api/health")
    def health():
        """The truth: 200 only when the database answers, otherwise 503 (watch this one)."""
        schema_guard.ensure(app)          # (re)creates the database/tables if they are missing
        try:
            db.session.execute(text("SELECT 1"))
            _safe_rollback()
            database_ok = True
        except Exception as exc:
            _safe_rollback()
            app.logger.warning("Health check: database not answering: %s", exc)
            database_ok = False
        body = dict(ok=database_ok, database="ok" if database_ok else "unreachable",
                    hardware_mode=hardware_mode(), scale=bool(app.config["SCALE_ENABLED"]), version=APP_VERSION)
        if not database_ok:
            body["error"] = DB_DOWN_MESSAGE
        return jsonify(body), 200 if database_ok else 503

    @app.get("/api/health/live")
    def live():
        """Is the web process running? (Render's health check: it must not restart the server just
        because the database is down - then visitors would see Render's error page instead of ours.)"""
        return jsonify(ok=True, version=APP_VERSION)

    frontend = app.config["FRONTEND_DIR"]
    versions = _asset_versions(frontend)
    pages = {}

    def page(name, status=200):
        """An HTML page with every local css/js/image link pointing at the file's current version."""
        if name not in pages:
            with open(os.path.join(frontend, name), encoding="utf-8") as fh:
                html = fh.read()

            def stamp(match):
                prefix, slash, link, quote = match.groups()
                version = versions.get(os.path.normpath(link).replace(os.sep, "/"))
                return f"{prefix}{slash}{link}?v={version}{quote}" if version else match.group(0)
            pages[name] = ASSET_LINK_RE.sub(stamp, html)
        return Response(pages[name], status=status, mimetype="text/html")

    def not_found_page():
        return page("404.html", 404)

    @app.get("/")
    def index():
        return page("index.html")

    @app.get("/<path:path>")
    def frontend_files(path):
        if path.startswith("api/"):
            return jsonify(error="Not found"), 404
        if path.endswith(".html") and "/" not in path and os.path.isfile(os.path.join(frontend, path)):
            return page(path)
        return send_from_directory(frontend, path)

    @app.errorhandler(HTTPException)
    def http_error(exc):
        if request.path.startswith("/api/"):
            return jsonify(error=exc.description or exc.name), exc.code
        if exc.code == 404 and request.method == "GET":
            return not_found_page()
        return exc

    @app.errorhandler(OperationalError)
    @app.errorhandler(DBAPIError)
    def database_error(exc):
        db.session.rollback()
        code = getattr(getattr(exc, "orig", None), "args", [None])[0]
        if code in DB_BUSY_CODES:
            app.logger.warning("Database busy: %s", exc)
            return jsonify(error="The shop was busy with the same item. Please try again."), 409
        if isinstance(exc, OperationalError):
            app.logger.error("Database unreachable: %s", exc)
            schema_guard.ready = False                # re-check the tables when it comes back
            return jsonify(error=DB_DOWN_MESSAGE, code="database_unavailable"), 503
        app.logger.exception("Database error")
        return jsonify(error="Something went wrong on the server"), 500

    @app.errorhandler(Exception)
    def server_error(exc):
        app.logger.exception("Unhandled error")
        _safe_rollback()
        return jsonify(error="Something went wrong on the server"), 500

    return app


app = create_app()

if __name__ == "__main__":
    # host 0.0.0.0 so phones and the Raspberry Pi on the same WiFi can reach this laptop.
    # FLASK_DEBUG=1 in .env gives auto-reload while coding; keep it 0 when the site is public,
    # because the debugger lets whoever opens the error page run code on this PC.
    port = to_int(os.getenv("PORT"), 5000)
    if port is None or not 1 <= port <= 65535:
        port = 5000
    app.run(host="0.0.0.0", port=port, debug=os.getenv("FLASK_DEBUG", "0") == "1")
