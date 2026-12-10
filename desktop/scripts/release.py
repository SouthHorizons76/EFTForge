"""Release the desktop app in one go.

Steps:
  1. Bump the version in tauri.conf.json, Cargo.toml and Cargo.lock (skipped
     when they already hold it), and commit that.
  2. Tag app-vX.Y.Z and push main and the tag.
  3. Wait for desktop-release.yml to build and publish the GitHub release.
  4. Mirror that release to Gitee (mirror_to_gitee.py, using CI's installer).

Usage:
    python desktop/scripts/release.py [--notes "..."]      # version from APP_VERSION in frontend/modules/config.js
    python desktop/scripts/release.py 2.3.14               # or name it
    python desktop/scripts/release.py --resume             # tag already pushed: just wait + mirror
Env:
    GITEE_TOKEN   required for the mirror step (checked before anything is pushed)
Needs the GitHub CLI (gh), logged in.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time

DESKTOP_DIR = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
REPO_DIR = os.path.dirname(DESKTOP_DIR)
TAURI_DIR = os.path.join(DESKTOP_DIR, "src-tauri")
CONF = os.path.join(TAURI_DIR, "tauri.conf.json")
CARGO_TOML = os.path.join(TAURI_DIR, "Cargo.toml")
CARGO_LOCK = os.path.join(TAURI_DIR, "Cargo.lock")
APP_CONFIG_JS = os.path.join(REPO_DIR, "frontend", "modules", "config.js")
WORKFLOW = "desktop-release.yml"


def _die(msg: str) -> None:
    sys.exit(f"release: {msg}")


def run(*cmd: str, capture: bool = False) -> str:
    print("$ " + " ".join(cmd))
    result = subprocess.run(cmd, cwd=REPO_DIR, text=True, capture_output=capture)
    if result.returncode != 0:
        if capture:
            sys.stderr.write(result.stderr)
        _die(f"command failed: {' '.join(cmd)}")
    # keep leading spaces: `git status --porcelain` puts the status in fixed columns
    return result.stdout.rstrip() if capture else ""


def _replace_once(path: str, pattern: str, repl: str) -> None:
    with open(path, encoding="utf-8", newline="") as f:
        text = f.read()
    new, count = re.subn(pattern, repl, text, count=1, flags=re.MULTILINE)
    if count != 1:
        _die(f"couldn't find the version in {path}")
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(new)


def bump_version(version: str) -> bool:
    """Write the version into the three files; return whether anything changed."""
    with open(CONF, encoding="utf-8") as f:
        current = json.load(f)["version"]
    _replace_once(CONF, r'^(  "version": )"[^"]*"', rf'\g<1>"{version}"')
    _replace_once(CARGO_TOML, r'^(version = )"[^"]*"', rf'\g<1>"{version}"')
    _replace_once(CARGO_LOCK, r'^(name = "eftforge-desktop"\r?\nversion = )"[^"]*"', rf'\g<1>"{version}"')
    if current != version:
        print(f"Version {current} -> {version}")
    return bool(run("git", "status", "--porcelain", "--", CONF, CARGO_TOML, CARGO_LOCK, capture=True))


def web_version() -> str:
    # the desktop release follows the web one, so default to the version the site ships
    with open(APP_CONFIG_JS, encoding="utf-8") as f:
        match = re.search(r'APP_VERSION:\s*"v?([^"]+)"', f.read())
    if not match:
        _die(f"no APP_VERSION in {APP_CONFIG_JS}")
    return match.group(1)


def preflight(tag: str) -> None:
    if run("git", "rev-parse", "--abbrev-ref", "HEAD", capture=True) != "main":
        _die("not on main")
    # we only commit the version files and CI builds the pushed tag, so other local changes (the
    # regenerated ammo chart, say) can't leak in; just say they're being left out
    version_files = {os.path.relpath(p, REPO_DIR).replace(os.sep, "/") for p in (CONF, CARGO_TOML, CARGO_LOCK)}
    status = run("git", "status", "--porcelain", "--untracked-files=no", capture=True).splitlines()
    dirty = "\n".join(line for line in status if line[3:] not in version_files)
    if dirty:
        print("Not part of this release (uncommitted):\n" + dirty)
    # a staged file would ride along in the release commit, so that one still stops us
    staged = run("git", "diff", "--cached", "--name-only", capture=True).splitlines()
    if any(path not in version_files for path in staged):
        _die("files are staged for commit; unstage them first:\n" + "\n".join(staged))
    run("git", "fetch", "origin", "main", "--tags")
    if run("git", "rev-list", "--count", "HEAD..origin/main", capture=True) != "0":
        _die("origin/main has commits you haven't pulled")
    if run("git", "tag", "-l", tag, capture=True):
        _die(f"tag {tag} already exists (use --resume if it's already pushed)")


def find_run(tag: str, timeout: int = 180) -> str:
    deadline = time.time() + timeout
    while time.time() < deadline:
        out = run(
            "gh", "run", "list", "--workflow", WORKFLOW, "--branch", tag, "--limit", "1",
            "--json", "databaseId", "--jq", ".[0].databaseId // empty", capture=True,
        )
        if out:
            return out
        time.sleep(10)
    _die(f"no {WORKFLOW} run showed up for {tag}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("version", nargs="?", help="e.g. 2.3.14; default: APP_VERSION in frontend/modules/config.js")
    parser.add_argument("--notes", default="", help="update prompt notes, passed to the Gitee manifest")
    parser.add_argument("--resume", action="store_true", help="tag already pushed: only wait for CI and mirror")
    parser.add_argument("--skip-mirror", action="store_true", help="stop after the GitHub release is published")
    args = parser.parse_args()

    version = (args.version or web_version()).removeprefix("app-v").removeprefix("v")
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        _die(f"not a version: {version}")
    tag = f"app-v{version}"
    print(f"Releasing desktop {tag}")

    if not args.skip_mirror and not os.environ.get("GITEE_TOKEN"):
        _die("GITEE_TOKEN not set (or pass --skip-mirror)")

    if not args.resume:
        preflight(tag)
        if bump_version(version):
            run("git", "add", "--", CONF, CARGO_TOML, CARGO_LOCK)
            run("git", "commit", "-m", f"desktop v{version}")
        run("git", "tag", tag)
        run("git", "push", "--atomic", "origin", "main", tag)

    run_id = find_run(tag)
    print(f"Watching {WORKFLOW} run {run_id}...")
    if subprocess.run(["gh", "run", "watch", run_id, "--exit-status", "--interval", "30"], cwd=REPO_DIR).returncode:
        _die(f"release build failed: gh run view {run_id} --log-failed")

    if args.skip_mirror:
        print(f"GitHub release published. Mirror later: python desktop/scripts/release.py {version} --resume")
        return

    mirror = [sys.executable, os.path.join(DESKTOP_DIR, "scripts", "mirror_to_gitee.py"), "--tag", tag]
    if args.notes:
        mirror += ["--notes", args.notes]
    if subprocess.run(mirror, cwd=REPO_DIR).returncode:
        _die(f"Gitee mirror failed; retry with: python desktop/scripts/mirror_to_gitee.py --tag {tag}")
    print(f"{tag} released on GitHub and Gitee.")


if __name__ == "__main__":
    main()
