"""Worker process: health endpoint and, unless FOLIO_JOBS=0, the ingestion job loop (folio.jobs)."""
import logging
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


JOBS: threading.Thread | None = None


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/health":
            return self.send_error(404)
        if JOBS is not None and not JOBS.is_alive():
            return self.send_error(503)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"status":"ok"}')

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    if os.environ.get("DATABASE_URL") and os.environ.get("FOLIO_JOBS", "1") != "0":
        from folio.jobs import run

        JOBS = threading.Thread(target=run, args=(os.environ["DATABASE_URL"], os.environ.get("FOLIO_OBJECTS", "/objects")),
                                daemon=True, name="jobs")
        JOBS.start()
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
