"""Local dev static file server: python -m http.server with room for a burst of connections,
for the Kitbash! viewer (dev_console.py runs it in the viewer's folder) and, through
DevServer, scripts/serve_frontend.py.

http.server only queues 5 connections waiting to be taken. A browser talking to it directly
opens at most 6 at a time, so that was enough, but `tailscale serve` (the dev site opened over
HTTPS on a phone) turns the phone's one HTTP/2 connection into as many parallel connections as
the page has files, and every one past the queue was refused: a page with half its scripts
answered 502. Nothing is cached, so a phone always runs the files as they are now.

Usage: serve_static.py [port], serving the current folder."""

import http.server
import os
import sys
from functools import partial


class DevServer(http.server.ThreadingHTTPServer):
    # Enough for every file a page asks for at once
    request_queue_size = 128
    daemon_threads = True


class NoStoreHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    handler = partial(NoStoreHandler, directory=os.getcwd())
    with DevServer(("", port), handler) as server:
        print(f"Serving {os.getcwd()} on port {port}")
        server.serve_forever()


if __name__ == "__main__":
    main()
