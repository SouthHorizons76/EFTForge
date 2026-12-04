"""Local dev static server for frontend/ (launch.bat), python -m http.server plus the one
rewrite the site needs: a loaded Atlas profile's address, /atlas/players/<mode>/<account ID>,
is the players page, whose script reads the player from the path. Keep in step with the prod
nginx rule and backend/desktop.py.

/kitbash/ serves a Kitbash! viewer when there is one, so the 3D viewer's game files mode
(config.VIEWER_GAME_URL) has its frame on our own origin, as production serves it: KITBASH_DIR,
else the deploy build of a Kitbash folder beside this repo (its dist/, which has the shapes the
mode needs), else that folder itself."""

import http.server
import os
import re
import sys
from functools import partial

FRONTEND_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "frontend")


def _kitbash_dir():
    if os.environ.get("KITBASH_DIR"):
        return os.environ["KITBASH_DIR"]
    repo = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "Kitbash")
    built = os.path.join(repo, "dist")
    return built if os.path.isfile(os.path.join(built, "viewer", "frame.html")) else repo


KITBASH_DIR = _kitbash_dir()
PLAYER_PATH = re.compile(r"^/atlas/players/[a-z]+/[0-9]{1,12}/?(?:[?#].*)?$")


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


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5500
    handler = partial(Handler, directory=FRONTEND_DIR)
    with http.server.ThreadingHTTPServer(("", port), handler) as server:
        print(f"Serving frontend on port {port}")
        if os.path.isdir(KITBASH_DIR):
            print(f"Serving /kitbash/ from {os.path.normpath(KITBASH_DIR)}")
        server.serve_forever()


if __name__ == "__main__":
    main()
