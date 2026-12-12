"""Local dev launcher behind launch.bat: starts the backend (backend/reset.py), the frontend's
static server (scripts/serve_frontend.py) and, where there are, the Kitbash! viewer and its 3D
render service (the players page's and the image generator's 3D full body), all without console
windows, and shows their output in a browser tab instead, at
http://127.0.0.1:5599, with a tab, a state and Restart / Stop buttons for each.

The processes run in one Windows job, so they all end with this launcher, however it ends.
Run launch.bat again while it's running and it only opens the console tab again.

Run with the venv's pythonw.exe so this launcher has no window either. BROWSER picks the
browser to open (Chrome by default), KITBASH_REPO the Kitbash! checkout (a Kitbash folder
beside this repo by default)."""

import collections
import ctypes
import json
import os
import re
import shutil
import socket
import subprocess
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
BACKEND_DIR = os.path.join(ROOT, "backend")
FRONTEND_DIR = os.path.join(ROOT, "frontend")
VENV_PY = os.path.join(BACKEND_DIR, "venv", "Scripts", "python.exe")
CONSOLE_PORT = 5599
CONSOLE_URL = f"http://127.0.0.1:{CONSOLE_PORT}/"
DEFAULT_BROWSER = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
# Lines kept for the page, across every process
KEEP_LINES = 20000

CREATE_NO_WINDOW = 0x08000000
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def default_procs():
    """What launch.bat runs: (id, label, command, working folder)."""
    procs = [
        ("backend", "Backend", [VENV_PY, "reset.py"], BACKEND_DIR),
        ("frontend", "Frontend", [VENV_PY, os.path.join(ROOT, "scripts", "serve_frontend.py"), "5500"], FRONTEND_DIR),
    ]
    kitbash = os.environ.get("KITBASH_REPO") or os.path.join(ROOT, "..", "Kitbash")
    if os.path.isfile(os.path.join(kitbash, "viewer", "frame.html")):
        # Not plain http.server: its 5 connection queue refuses a phone's burst through `tailscale serve`
        procs.append(
            (
                "viewer",
                "Kitbash! viewer",
                [VENV_PY, os.path.join(ROOT, "scripts", "serve_static.py"), "8765"],
                os.path.normpath(kitbash),
            )
        )
    # the backend's KITBASH_RENDER_URL in local dev (127.0.0.1:8770, the service's own default port)
    node = shutil.which("node")
    if node and os.path.isfile(os.path.join(kitbash, "scripts", "render_service.mjs")):
        procs.append(
            (
                "render",
                "Kitbash! render",
                [node, os.path.join("scripts", "render_service.mjs")],
                os.path.normpath(kitbash),
            )
        )
    return procs


class Job:
    """A Windows job that kills everything in it when this launcher goes, the servers' own
    children (uvicorn's reloader and worker) included. Does nothing off Windows."""

    def __init__(self):
        self.handle = None
        if os.name != "nt":
            return
        k32 = ctypes.windll.kernel32
        k32.CreateJobObjectW.restype = ctypes.c_void_p
        k32.OpenProcess.restype = ctypes.c_void_p
        k32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        k32.SetInformationJobObject.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
        k32.CloseHandle.argtypes = [ctypes.c_void_p]
        self.k32 = k32
        handle = k32.CreateJobObjectW(None, None)
        if not handle:
            return

        class Basic(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", ctypes.c_uint32),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", ctypes.c_uint32),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", ctypes.c_uint32),
                ("SchedulingClass", ctypes.c_uint32),
            ]

        class Extended(ctypes.Structure):
            _fields_ = [("Basic", Basic), ("Io", ctypes.c_uint64 * 6)] + [
                (name, ctypes.c_size_t)
                for name in ("ProcessMemoryLimit", "JobMemoryLimit", "PeakProcessMemoryUsed", "PeakJobMemoryUsed")
            ]

        info = Extended()
        info.Basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if k32.SetInformationJobObject(handle, 9, ctypes.byref(info), ctypes.sizeof(info)):
            self.handle = handle
        else:
            k32.CloseHandle(handle)

    def add(self, pid):
        if not self.handle:
            return
        proc = self.k32.OpenProcess(0x0101, False, pid)  # PROCESS_SET_QUOTA | PROCESS_TERMINATE
        if proc:
            self.k32.AssignProcessToJobObject(self.handle, proc)
            self.k32.CloseHandle(proc)


class Log:
    """Every process's output and state changes in one numbered list, which the page follows."""

    def __init__(self):
        self.entries = collections.deque(maxlen=KEEP_LINES)
        self.seq = 0
        self.cond = threading.Condition()

    def add(self, proc, kind, text):
        with self.cond:
            self.seq += 1
            self.entries.append({"seq": self.seq, "proc": proc, "kind": kind, "text": text, "at": time.time()})
            self.cond.notify_all()

    def since(self, seq, wait=None):
        with self.cond:
            if wait and self.seq <= seq:
                self.cond.wait(wait)
            return [e for e in self.entries if e["seq"] > seq]


class Proc:
    def __init__(self, pid, label, cmd, cwd, log, job):
        self.id, self.label, self.cmd, self.cwd = pid, label, cmd, cwd
        self.log, self.job = log, job
        self.popen = None
        self.state = "stopped"
        self.lock = threading.Lock()

    def start(self):
        with self.lock:
            if self.popen and self.popen.poll() is None:
                return
            env = {**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"}
            self.log.add(self.id, "info", f"> {subprocess.list2cmdline(self.cmd)}")
            try:
                self.popen = subprocess.Popen(
                    self.cmd,
                    cwd=self.cwd,
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    creationflags=CREATE_NO_WINDOW if os.name == "nt" else 0,
                )
            except OSError as e:
                self._set_state("exited", f"Couldn't start: {e}")
                return
            self.job.add(self.popen.pid)
            self._set_state("running", "Started")
            threading.Thread(target=self._read, args=(self.popen,), daemon=True).start()

    def _read(self, popen):
        for raw in iter(popen.stdout.readline, b""):
            text = raw.decode("utf-8", errors="replace").rstrip("\r\n")
            # A progress bar redraws its line with \r: keep what it shows last
            text = ANSI.sub("", text.split("\r")[-1] if "\r" in text else text)
            self.log.add(self.id, "out", text)
        code = popen.wait()
        with self.lock:
            if self.popen is popen and self.state != "stopped":
                self._set_state("exited", f"Exited with code {code}")

    def stop(self):
        with self.lock:
            popen = self.popen
            if not popen or popen.poll() is not None:
                self._set_state("stopped", "Stopped")
                return
            self._set_state("stopped", "Stopping")
        # The whole tree: uvicorn --reload runs the server in a child of its own
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(popen.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=CREATE_NO_WINDOW,
            )
        else:
            popen.kill()
        try:
            popen.wait(10)
        except subprocess.TimeoutExpired:
            pass
        self.log.add(self.id, "info", "Stopped")

    def restart(self):
        self.stop()
        self.start()

    def _set_state(self, state, note):
        self.state = state
        self.log.add(self.id, "state", state)
        self.log.add(self.id, "info", note)

    def info(self):
        return {"id": self.id, "label": self.label, "state": self.state}


class Console:
    def __init__(self, procs, port=CONSOLE_PORT):
        self.log = Log()
        self.job = Job()
        self.procs = {pid: Proc(pid, label, cmd, cwd, self.log, self.job) for pid, label, cmd, cwd in procs}
        self.port = port
        self.server = None

    def serve(self):
        console = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, code, body, kind="application/json"):
                data = body.encode("utf-8") if isinstance(body, str) else body
                self.send_response(code)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                path = urlparse(self.path).path
                if path == "/":
                    self._send(200, PAGE, "text/html; charset=utf-8")
                elif path == "/procs":
                    self._send(200, json.dumps([p.info() for p in console.procs.values()]))
                elif path == "/events":
                    self._events()
                else:
                    self._send(404, "{}")

            def do_POST(self):
                parts = urlparse(self.path).path.strip("/").split("/")
                if parts == ["quit"]:
                    self._send(200, "{}")
                    threading.Thread(target=console.quit, daemon=True).start()
                    return
                if len(parts) != 2 or parts[0] not in ("start", "stop", "restart") or parts[1] not in console.procs:
                    self._send(404, "{}")
                    return
                proc = console.procs[parts[1]]
                threading.Thread(target=getattr(proc, parts[0]), daemon=True).start()
                self._send(200, "{}")

            # Server-sent events: every entry after the one the page has, then each new one
            def _events(self):
                try:
                    seen = int(self.headers.get("Last-Event-ID") or 0)
                except ValueError:
                    seen = 0
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                try:
                    while True:
                        entries = console.log.since(seen, wait=15)
                        if not entries:
                            self.wfile.write(b": ping\n\n")
                        for e in entries:
                            self.wfile.write(f"id: {e['seq']}\ndata: {json.dumps(e)}\n\n".encode("utf-8"))
                            seen = e["seq"]
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionError, OSError):
                    return

        ThreadingHTTPServer.daemon_threads = True
        self.server = ThreadingHTTPServer(("127.0.0.1", self.port), Handler)
        return self.server

    def start_all(self):
        for proc in self.procs.values():
            proc.start()

    def quit(self):
        for proc in self.procs.values():
            proc.stop()
        if self.server:
            self.server.shutdown()


def _running_already(port):
    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


def _open_browser(urls):
    browser = os.environ.get("BROWSER") or DEFAULT_BROWSER
    if os.path.isfile(browser):
        subprocess.Popen([browser, "--new-window", *urls], creationflags=CREATE_NO_WINDOW if os.name == "nt" else 0)
        return
    for url in urls:
        webbrowser.open(url)


def main():
    if _running_already(CONSOLE_PORT):
        _open_browser([CONSOLE_URL])
        return
    console = Console(default_procs())
    server = console.serve()
    console.start_all()
    _open_browser([CONSOLE_URL])
    server.serve_forever()


PAGE = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>EFTForge dev console</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; height: 100vh; display: flex; flex-direction: column; background: #111; color: #ccc;
         font: 13px/1.45 Consolas, "Cascadia Mono", monospace; }
  header { display: flex; align-items: center; gap: 6px; padding: 8px 10px; background: #1a1a1a; border-bottom: 1px solid #2a2a2a; }
  .tab { display: flex; align-items: center; gap: 7px; padding: 5px 12px; border: 1px solid #333; border-radius: 4px;
         background: #202020; color: #aaa; cursor: pointer; font: inherit; }
  .tab.active { background: #2c2c2c; color: #eee; border-color: #555; }
  .tab .unread { color: #d9b44a; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #666; }
  .dot.running { background: #4caf50; }
  .dot.exited { background: #e05555; }
  .spacer { flex: 1; }
  button.act { padding: 5px 10px; border: 1px solid #333; border-radius: 4px; background: #202020; color: #bbb; cursor: pointer; font: inherit; }
  button.act:hover { background: #2a2a2a; color: #eee; }
  button.danger { border-color: #5a2a2a; color: #e08080; }
  a { color: #7fb0e0; text-decoration: none; margin: 0 4px; }
  a:hover { text-decoration: underline; }
  main { flex: 1; min-height: 0; position: relative; }
  .pane { position: absolute; inset: 0; overflow: auto; padding: 8px 12px; white-space: pre-wrap; overflow-wrap: anywhere; display: none; }
  .pane.active { display: block; }
  .line.info { color: #7fb0e0; }
  .line.err { color: #e07070; }
  .line.warn { color: #d9b44a; }
  .line.ok { color: #7cc47f; }
  .s2 { color: #7cc47f; }
  .s3 { color: #7fb0e0; }
  .s4 { color: #d9b44a; }
  .s5 { color: #e07070; }
  .lv-debug { color: #777; }
  .lv-info { color: #6f93b8; }
  .lv-warn { color: #d9b44a; }
  .lv-err { color: #e07070; }
  #offline { display: none; padding: 6px 12px; background: #3a1f1f; color: #e8a0a0; }
  body.offline #offline { display: block; }
</style>
</head>
<body>
<header>
  <div id="tabs" style="display:flex;gap:6px"></div>
  <span class="spacer"></span>
  <a href="http://127.0.0.1:5500" target="_blank">Site</a>
  <a href="http://127.0.0.1:8000/docs" target="_blank">API docs</a>
  <button class="act" id="clear">Clear</button>
  <button class="act" id="restart">Restart</button>
  <button class="act" id="stop">Stop</button>
  <button class="act danger" id="quit">Stop everything</button>
</header>
<div id="offline">The launcher isn't running. Start it again with launch.bat.</div>
<main id="panes"></main>
<script>
const tabs = document.getElementById("tabs");
const panes = document.getElementById("panes");
const procs = {};
let active = null;
const MAX_LINES = 5000;

// A request line from uvicorn or http.server: what's before the status, the status, its
// reason ("OK", or "-" from http.server), then the rest
const ACCESS = /^(.*"(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS) [^"]*")\s+(\d{3})((?: [A-Za-z][A-Za-z ]*| -)?)(.*)$/;
// A log level near the start of a line ("INFO:", "2026-... WARNING ...")
const LEVEL = /^(.{0,40}?)\b(DEBUG|INFO|WARNING|WARN|ERROR|CRITICAL)\b(.*)$/;
const LEVEL_CLASS = { DEBUG: "lv-debug", INFO: "lv-info", WARNING: "lv-warn", WARN: "lv-warn", ERROR: "lv-err", CRITICAL: "lv-err" };

function span(parent, text, cls) {
  if (!text) return;
  if (!cls) { parent.appendChild(document.createTextNode(text)); return; }
  const s = document.createElement("span");
  s.className = cls;
  s.textContent = text;
  parent.appendChild(s);
}

// The text before a status, with its log level colored
function withLevel(parent, text) {
  const m = LEVEL.exec(text);
  if (!m) { span(parent, text); return; }
  span(parent, m[1]);
  span(parent, m[2], LEVEL_CLASS[m[2]]);
  span(parent, m[3]);
}

// Color one line's parts: a request's status by its class, the log level, and whole lines
// for a traceback (from its first line to the exception that ends it) or an error
function render(line, text, p) {
  if (/^Traceback \(most recent call last\)/.test(text)) p.traceback = true;
  if (p.traceback) {
    line.classList.add("err");
    // The traceback's frames are indented; the exception line ends it
    if (!/^(?:Traceback|\s)/.test(text)) p.traceback = false;
    span(line, text);
    return;
  }
  const req = ACCESS.exec(text);
  if (req) {
    const code = Number(req[2]);
    withLevel(line, req[1] + " ");
    span(line, req[2] + req[3], "s" + Math.min(5, Math.max(2, Math.floor(code / 100))));
    span(line, req[4]);
    return;
  }
  // http.server's own note on a failed request: "code 404, message File not found"
  const failed = /\bcode ([45])\d\d, message\b/.exec(text);
  if (failed) { line.classList.add(failed[1] === "5" ? "err" : "warn"); span(line, text); return; }
  const level = LEVEL.exec(text);
  if (level && LEVEL_CLASS[level[2]] === "lv-err") line.classList.add("err");
  else if (!level && /\b(?:error|exception|failed)\b/i.test(text)) line.classList.add("err");
  else if (/application startup complete|serving (?:frontend|http)/i.test(text)) line.classList.add("ok");
  withLevel(line, text);
}

function addProc(p) {
  const tab = document.createElement("button");
  tab.className = "tab";
  tab.innerHTML = '<span class="dot"></span><span class="name"></span><span class="unread"></span>';
  tab.querySelector(".name").textContent = p.label;
  tab.onclick = () => show(p.id);
  tabs.appendChild(tab);
  const pane = document.createElement("div");
  pane.className = "pane";
  panes.appendChild(pane);
  procs[p.id] = { tab, pane, unread: 0 };
  setState(p.id, p.state);
  if (!active) show(p.id);
}

function setState(id, state) {
  const dot = procs[id].tab.querySelector(".dot");
  dot.className = "dot " + state;
  dot.title = state;
}

function show(id) {
  active = id;
  for (const [key, p] of Object.entries(procs)) {
    p.tab.classList.toggle("active", key === id);
    p.pane.classList.toggle("active", key === id);
  }
  procs[id].unread = 0;
  procs[id].tab.querySelector(".unread").textContent = "";
  procs[id].pane.scrollTop = procs[id].pane.scrollHeight;
}

function addLine(e) {
  const p = procs[e.proc];
  if (!p) return;
  if (e.kind === "state") { setState(e.proc, e.text); return; }
  // Follow the bottom unless the reader scrolled up to read something
  const atBottom = p.pane.scrollHeight - p.pane.scrollTop - p.pane.clientHeight < 40;
  const line = document.createElement("div");
  line.className = "line";
  if (e.kind === "info") { line.classList.add("info"); line.textContent = e.text; }
  else render(line, e.text, p);
  p.pane.appendChild(line);
  while (p.pane.childElementCount > MAX_LINES) p.pane.firstElementChild.remove();
  if (atBottom) p.pane.scrollTop = p.pane.scrollHeight;
  if (e.proc !== active) {
    p.unread++;
    p.tab.querySelector(".unread").textContent = p.unread > 999 ? "999+" : String(p.unread);
  }
}

function post(path) { return fetch(path, { method: "POST" }).catch(() => {}); }
document.getElementById("restart").onclick = () => active && post("/restart/" + active);
document.getElementById("stop").onclick = () => active && post("/stop/" + active);
document.getElementById("clear").onclick = () => { if (active) procs[active].pane.textContent = ""; };
document.getElementById("quit").onclick = () => {
  if (confirm("Stop the backend, the frontend server, the Kitbash! viewer and render service, and this console?")) post("/quit");
};

fetch("/procs").then(r => r.json()).then(list => {
  list.forEach(addProc);
  const events = new EventSource("/events");
  events.onmessage = (m) => addLine(JSON.parse(m.data));
  events.onopen = () => document.body.classList.remove("offline");
  events.onerror = () => document.body.classList.add("offline");
});
</script>
</body>
</html>
"""


def _report_crash():
    # pythonw has no window to print to, so a launcher that can't start says why in a message box
    import traceback

    text = traceback.format_exc()
    if os.name == "nt":
        ctypes.windll.user32.MessageBoxW(None, text[-1500:], "EFTForge dev console couldn't start", 0x10)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        _report_crash()
        raise
