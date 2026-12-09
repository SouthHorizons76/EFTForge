"""Local dev static server for frontend/ (launch.bat), python -m http.server plus the one
rewrite the site needs: a loaded Atlas profile's address, /atlas/players/<mode>/<account ID>,
is the players page, whose script reads the player from the path. Keep in step with the prod
nginx rule and backend/desktop.py.

/kitbash/ serves a Kitbash! viewer when there is one, so the 3D viewer's game files mode
(config.VIEWER_GAME_URL) has its frame on our own origin, as production serves it: KITBASH_DIR,
else the deploy build of a Kitbash folder beside this repo (its dist/, which has the shapes the
mode needs), else that folder itself.

A page asked for by another device on the network (a phone on the same Wi-Fi, by this PC's
address) gets this PC's address added to its Content-Security-Policy beside 127.0.0.1, so it
may reach the backend and the 3D viewer there, as config.js points it to. Nothing is cached,
so a phone always runs the files as they are now."""

import http.server
import os
import re
import sys
from functools import partial

from serve_static import DevServer

FRONTEND_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "frontend")


def _kitbash_dir():
    if os.environ.get("KITBASH_DIR"):
        return os.environ["KITBASH_DIR"]
    repo = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "Kitbash")
    built = os.path.join(repo, "dist")
    return built if os.path.isfile(os.path.join(built, "viewer", "frame.html")) else repo


KITBASH_DIR = _kitbash_dir()
PLAYER_PATH = re.compile(r"^/atlas/players/[a-z]+/[0-9]{1,12}/?(?:[?#].*)?$")
LOOPBACK = {"localhost", "127.0.0.1", "[::1]"}
# The dev ports the CSP names, the backend and the Kitbash! viewer, each with the HTTPS port
# `tailscale serve` gives it for a phone opening the dev site over HTTPS (modules/config.js)
DEV_PORTS = {"8000": "8443", "8765": "10000"}


class Handler(http.server.SimpleHTTPRequestHandler):
    def translate_path(self, path):
        if PLAYER_PATH.match(path):
            path = "/atlas/players/index.html"
        if (path == "/kitbash" or path.startswith("/kitbash/")) and os.path.isdir(KITBASH_DIR):
            # Same mapping as the base class, from the Kitbash! repo instead of frontend/.
            served = self.directory
            self.directory = KITBASH_DIR
            try:
                return super().translate_path(path.removeprefix("/kitbash") or "/")
            finally:
                self.directory = served
        return super().translate_path(path)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _lan_host(self):
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0].lower()
        return None if not host or host in LOOPBACK else host

    def do_GET(self):
        host = self._lan_host()
        target = self.translate_path(self.path)
        if os.path.isdir(target):
            target = os.path.join(target, "index.html")
        if not host or not target.endswith(".html") or not os.path.isfile(target):
            return super().do_GET()
        with open(target, encoding="utf-8") as f:
            page = f.read()
        for port, https_port in DEV_PORTS.items():
            page = page.replace(
                f"http://127.0.0.1:{port}", f"http://127.0.0.1:{port} http://{host}:{port} https://{host}:{https_port}"
            )
        body = page.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5500
    handler = partial(Handler, directory=FRONTEND_DIR)
    # Room for a phone's burst of parallel requests through `tailscale serve` (serve_static.py)
    with DevServer(("", port), handler) as server:
        print(f"Serving frontend on port {port}")
        if os.path.isdir(KITBASH_DIR):
            print(f"Serving /kitbash/ from {os.path.normpath(KITBASH_DIR)}")
        server.serve_forever()


if __name__ == "__main__":
    main()
