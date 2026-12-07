"""Mirror a desktop release to Gitee for users in China.

Steps:
  0. Download the installer (+ .sig) from the GitHub release desktop-release.yml
     published (or, with --local, take the local tauri build output).
  1. Create (or reuse) a release with the same tag on the Gitee mirror repo.
  2. Upload the NSIS installer (+ .sig) as release attachments - unless the
     installer is over Gitee's hard 100MB per-attachment limit, in which case
     the release keeps no attachment and the manifest's "url" (below) falls
     back to the GitHub release asset instead. This only affects the large
     binary download; latest.json itself still gets published to the Gitee
     assets repo, so the in-app update *check* stays fast for China-based
     users even when the actual download has to come from GitHub.
  3. Build the Gitee variant of latest.json - identical to the GitHub one but
     pointing at wherever step 2 actually put the installer - and commit it
     to the assets repo at desktop/latest.json (the raw URL the app's
     updater checks first).

  Before step 2, installers on all but the --keep (default 2) newest earlier
  releases are pruned, since Gitee caps a repo's attachments at 1GB in total.

Usage:
    python desktop/scripts/mirror_to_gitee.py --tag app-v0.1.0 [--notes "..."] [--keep 2] [--local]
Env:
    GITEE_TOKEN          personal access token (required)
    GITEE_OWNER          default: morph1ne
    GITEE_RELEASES_REPO  repo that hosts the release attachments, default: eftforge-gitee-mirror
    GITEE_ASSETS_REPO    repo whose raw files serve latest.json, default: eftforge-assets
    GITHUB_MIRROR_OWNER  GitHub owner to fall back to when the exe is too big, default: SouthHorizons76
    GITHUB_MIRROR_REPO   GitHub repo to fall back to when the exe is too big, default: EFTForge
"""

import argparse
import base64
import glob
import json
import os
import sys
import time
import uuid
from datetime import datetime, timezone

import requests

UPLOAD_RETRIES = 4
UPLOAD_RETRY_BACKOFF_SECS = 20  # doubles each attempt: 20s, 40s, 80s
UPLOAD_CHUNK_BYTES = 256 * 1024
# (connect, read) - the read timeout also bounds each socket send, so a dead
# connection aborts in two minutes instead of sitting there for ten
UPLOAD_TIMEOUT = (30, 120)

# Gitee's actual cap is 100MB; staying a little under it leaves room for
# filesystem/transfer overhead instead of finding out exactly at the edge.
GITEE_MAX_ATTACHMENT_BYTES = 95_000_000

API = "https://gitee.com/api/v5"

DESKTOP_DIR = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
BUNDLE_DIR  = os.path.join(DESKTOP_DIR, "src-tauri", "target", "release", "bundle", "nsis")

TOKEN = os.environ.get("GITEE_TOKEN", "")
OWNER = os.environ.get("GITEE_OWNER", "morph1ne")
RELEASES_REPO = os.environ.get("GITEE_RELEASES_REPO", "eftforge-gitee-mirror")
ASSETS_REPO   = os.environ.get("GITEE_ASSETS_REPO", "eftforge-assets")
GITHUB_OWNER  = os.environ.get("GITHUB_MIRROR_OWNER", "SouthHorizons76")
GITHUB_REPO   = os.environ.get("GITHUB_MIRROR_REPO", "EFTForge")


def _die(msg: str) -> None:
    sys.exit(f"mirror_to_gitee: {msg}")


def find_bundle(version: str) -> tuple[str, str]:
    # Match the exe to the requested version - this script usually runs on a
    # dev machine whose bundle dir accumulates exes from previous builds, and
    # a bare *-setup.exe glob picks the oldest one alphabetically (this once
    # published a "1.4.8" manifest that pointed at the 1.4.7 installer).
    exes = glob.glob(os.path.join(BUNDLE_DIR, f"*_{version}_*-setup.exe"))
    if not exes:
        _die(f"no NSIS setup exe for version {version} in {BUNDLE_DIR}")
    exe = exes[0]
    sig = exe + ".sig"
    if not os.path.exists(sig):
        _die(f"missing {sig}")
    return exe, sig


def download_github_bundle(tag: str, version: str) -> tuple[str, str]:
    # Mirror the exact installer CI published, so Gitee and GitHub serve the
    # same bytes and we don't need a local `tauri build` of every release.
    release = requests.get(
        f"https://api.github.com/repos/{GITHUB_OWNER}/{GITHUB_REPO}/releases/tags/{tag}", timeout=30
    )
    if release.status_code != 200:
        _die(f"GitHub release {tag} not found ({release.status_code}) - has desktop-release.yml finished?")
    assets = {a["name"]: a["browser_download_url"] for a in release.json().get("assets", [])}
    exe_name = next((n for n in assets if n.endswith(f"_{version}_x64-setup.exe")), None)
    if not exe_name or exe_name + ".sig" not in assets:
        _die(f"GitHub release {tag} has no installer + .sig for version {version}")

    out_dir = os.path.join(DESKTOP_DIR, "dist-mirror", tag)
    os.makedirs(out_dir, exist_ok=True)
    paths = []
    for name in (exe_name, exe_name + ".sig"):
        dest = os.path.join(out_dir, name)
        print(f"Downloading {name} from GitHub...")
        with requests.get(assets[name], stream=True, timeout=(30, 120)) as r:
            r.raise_for_status()
            with open(dest + ".part", "wb") as f:
                for chunk in r.iter_content(UPLOAD_CHUNK_BYTES):
                    f.write(chunk)
        os.replace(dest + ".part", dest)
        paths.append(dest)
    return paths[0], paths[1]


def ensure_release(tag: str, notes: str) -> int:
    """Create the release on the mirror repo, or return the existing one."""
    r = requests.get(
        f"{API}/repos/{OWNER}/{RELEASES_REPO}/releases/tags/{tag}",
        params={"access_token": TOKEN}, timeout=30,
    )
    if r.status_code == 200 and r.json():
        return r.json()["id"]
    r = requests.post(
        f"{API}/repos/{OWNER}/{RELEASES_REPO}/releases",
        json={
            "access_token": TOKEN,
            "tag_name": tag,
            "name": f"EFTForge Desktop {tag}",
            "body": notes or f"EFTForge desktop release {tag}",
            "target_commitish": "main",
        },
        timeout=30,
    )
    if r.status_code not in (200, 201):
        _die(f"release create failed ({r.status_code}): {r.text[:500]}")
    return r.json()["id"]


class _ProgressBody:
    """Multipart body we stream ourselves so we can print upload progress.
    requests' own files= path buffers the whole body and stays silent, which
    makes a slow cross-border upload look exactly like a hang."""

    def __init__(self, path: str, boundary: str):
        self.path = path
        self.head = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{os.path.basename(path)}"\r\n'
            f"Content-Type: application/octet-stream\r\n\r\n"
        ).encode()
        self.tail = f"\r\n--{boundary}--\r\n".encode()
        self.size = os.path.getsize(path)

    def __len__(self) -> int:
        return len(self.head) + self.size + len(self.tail)

    def __iter__(self):
        yield self.head
        sent = 0
        last_print = 0.0
        started = time.monotonic()
        with open(self.path, "rb") as f:
            while chunk := f.read(UPLOAD_CHUNK_BYTES):
                yield chunk
                sent += len(chunk)
                now = time.monotonic()
                if now - last_print >= 5 or sent == self.size:
                    last_print = now
                    rate = sent / max(now - started, 1e-6) / 1_000_000
                    print(f"  {os.path.basename(self.path)}: {sent / self.size:6.1%} "
                          f"({sent / 1_000_000:.1f}/{self.size / 1_000_000:.1f}MB, {rate:.2f}MB/s)", flush=True)
        yield self.tail


def list_attachments(release_id: int) -> list:
    """The release's attachments as Gitee lists them, or [] if it won't say."""
    try:
        r = requests.get(
            f"{API}/repos/{OWNER}/{RELEASES_REPO}/releases/{release_id}/attach_files",
            params={"access_token": TOKEN, "per_page": 100}, timeout=30,
        )
    except requests.exceptions.RequestException:
        return []
    if r.status_code != 200 or not isinstance(r.json(), list):
        return []
    return r.json()


def prune_old_installers(keep: int, current_tag: str) -> None:
    """Gitee caps all of a repo's release attachments at 1GB together, so every
    installer we mirror eats into room the next one needs. Drop the installer and
    its .sig from every release but the `keep` newest before this one. The release
    pages, tags and source archives stay, and every installer is still on GitHub;
    the updater only ever points at the newest one."""
    releases, page = [], 1
    while True:
        r = requests.get(
            f"{API}/repos/{OWNER}/{RELEASES_REPO}/releases",
            params={"access_token": TOKEN, "per_page": 100, "page": page}, timeout=30,
        )
        if r.status_code != 200 or not isinstance(r.json(), list):
            _die(f"listing releases to prune failed ({r.status_code}): {r.text[:500]}")
        releases += r.json()
        if len(r.json()) < 100:
            break
        page += 1

    older = [rel for rel in releases if rel.get("tag_name") != current_tag]
    older.sort(key=lambda rel: rel.get("created_at", ""), reverse=True)
    for rel in older[keep:]:
        for item in list_attachments(rel["id"]):
            name = item.get("name", "")
            if not name.endswith((".exe", ".exe.sig")):
                continue
            d = requests.delete(
                f"{API}/repos/{OWNER}/{RELEASES_REPO}/releases/{rel['id']}/attach_files/{item['id']}",
                params={"access_token": TOKEN}, timeout=30,
            )
            if d.status_code not in (200, 204):
                _die(f"removing {name} from {rel.get('tag_name')} failed ({d.status_code}): {d.text[:500]}")
            print(f"pruned {name} from {rel.get('tag_name')}")


def find_attachment(release_id: int, name: str) -> str:
    """Return the download URL of an attachment the release already has, or "".
    An attempt we gave up on can still land server side, and a rerun shouldn't
    upload the same file twice."""
    for item in list_attachments(release_id):
        if item.get("name") == name:
            return item.get("browser_download_url") or item.get("download_url") or ""
    return ""


def upload_attachment(release_id: int, path: str) -> str:
    """Upload with retries - cross-border connections to Gitee stall often
    enough that a single attempt isn't reliable."""
    name = os.path.basename(path)
    existing = find_attachment(release_id, name)
    if existing:
        print(f"{name} already attached, reusing it")
        return existing

    last_err = None
    for attempt in range(1, UPLOAD_RETRIES + 1):
        print(f"uploading {name} (attempt {attempt}/{UPLOAD_RETRIES})", flush=True)
        boundary = uuid.uuid4().hex
        try:
            r = requests.post(
                f"{API}/repos/{OWNER}/{RELEASES_REPO}/releases/{release_id}/attach_files",
                params={"access_token": TOKEN},
                data=_ProgressBody(path, boundary),
                headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
                timeout=UPLOAD_TIMEOUT,
            )
            if r.status_code in (200, 201):
                data = r.json()
                return data.get("browser_download_url") or data.get("download_url") or ""
            last_err = f"{r.status_code}: {r.text[:500]}"
        except requests.exceptions.RequestException as exc:
            last_err = str(exc)

        existing = find_attachment(release_id, name)
        if existing:
            print(f"{name} landed on Gitee despite the error, using it")
            return existing

        if attempt < UPLOAD_RETRIES:
            wait = UPLOAD_RETRY_BACKOFF_SECS * (2 ** (attempt - 1))
            print(f"attachment upload attempt {attempt}/{UPLOAD_RETRIES} failed ({last_err}); retrying in {wait}s")
            time.sleep(wait)

    _die(f"attachment upload failed for {path} after {UPLOAD_RETRIES} attempts: {last_err}")
    return ""  # unreachable, _die exits


def upsert_assets_file(repo_path: str, content: bytes, message: str) -> None:
    """Create or update a file in the assets repo via the contents API."""
    url = f"{API}/repos/{OWNER}/{ASSETS_REPO}/contents/{repo_path}"
    b64 = base64.b64encode(content).decode()
    existing = requests.get(url, params={"access_token": TOKEN, "ref": "master"}, timeout=30)
    if existing.status_code == 200 and isinstance(existing.json(), dict) and existing.json().get("sha"):
        r = requests.put(url, json={
            "access_token": TOKEN, "content": b64, "message": message,
            "sha": existing.json()["sha"], "branch": "master",
        }, timeout=60)
    else:
        r = requests.post(url, json={
            "access_token": TOKEN, "content": b64, "message": message, "branch": "master",
        }, timeout=60)
    if r.status_code not in (200, 201):
        _die(f"assets repo update failed ({r.status_code}): {r.text[:500]}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--tag", required=True)
    parser.add_argument("--notes", default="")
    parser.add_argument("--keep", type=int, default=2,
                        help="earlier releases that keep their installer on Gitee (the rest are pruned); -1 prunes nothing")
    parser.add_argument("--local", action="store_true",
                        help="mirror the local tauri build output instead of the GitHub release's installer")
    args = parser.parse_args()

    if not TOKEN:
        _die("GITEE_TOKEN not set")

    version = args.tag.removeprefix("app-v").removeprefix("v")
    exe, sig = find_bundle(version) if args.local else download_github_bundle(args.tag, version)
    with open(sig, "r", encoding="utf-8") as f:
        signature = f.read().strip()

    exe_size = os.path.getsize(exe)
    if exe_size > GITEE_MAX_ATTACHMENT_BYTES:
        # Over Gitee's cap - skip the attachment upload entirely (it would
        # just fail) and point the manifest at the GitHub release asset
        # instead. That release must already exist under this same tag
        # (desktop-release.yml publishes it before this script ever runs).
        #
        # Critically, the signature must come from THAT SAME GitHub-built
        # exe, not the local one read above: this script runs against a
        # local `tauri build` output, which is a separate, independently-
        # signed build from whatever desktop-release.yml produced on a CI
        # runner. The two exes aren't byte-identical even at the same
        # version (different build machine/timestamps), so a signature
        # computed over the local exe will fail Tauri's Ed25519 verification
        # against the GitHub-hosted binary. Fetch CI's own .sig instead so
        # the signature actually matches the bytes the URL points at.
        github_url = f"https://github.com/{GITHUB_OWNER}/{GITHUB_REPO}/releases/download/{args.tag}/{os.path.basename(exe)}"
        sig_resp = requests.get(github_url + ".sig", timeout=30)
        if sig_resp.status_code != 200:
            _die(
                f"installer is over Gitee's attachment cap and the GitHub release's .sig "
                f"couldn't be fetched ({sig_resp.status_code}) from {github_url}.sig - "
                f"has desktop-release.yml published this tag yet?"
            )
        signature = sig_resp.text.strip()
        print(
            f"installer is {exe_size / 1_000_000:.1f}MB, over Gitee's ~100MB attachment cap - "
            f"falling back to the GitHub asset (and its matching signature) for: {github_url}"
        )
        notes = args.notes or (
            f"EFTForge 桌面版 {version}。安装包体积超过 Gitee 附件限制，"
            f"请改为从 GitHub 下载：{github_url}"
        )
        release_id = ensure_release(args.tag, notes)
        print(f"Gitee release id: {release_id}")
        exe_url = github_url
    else:
        release_id = ensure_release(args.tag, args.notes)
        print(f"Gitee release id: {release_id}")

        # make room under the 1GB attachment quota before adding this installer
        if args.keep >= 0:
            prune_old_installers(args.keep, args.tag)

        exe_url = upload_attachment(release_id, exe)
        upload_attachment(release_id, sig)
        if not exe_url:
            _die("Gitee did not return a download URL for the installer")
        print(f"Installer mirrored: {exe_url}")

    manifest = {
        "version": version,
        "notes": args.notes or f"EFTForge desktop {version}",
        "pub_date": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platforms": {
            "windows-x86_64": {"signature": signature, "url": exe_url},
        },
    }
    upsert_assets_file(
        "desktop/latest.json",
        json.dumps(manifest, indent=2).encode("utf-8"),
        f"desktop updater manifest {args.tag}",
    )
    print(f"Updater manifest published: https://gitee.com/{OWNER}/{ASSETS_REPO}/raw/master/desktop/latest.json")


if __name__ == "__main__":
    main()
