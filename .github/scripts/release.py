"""Publish the checked Linux artifact for the commit selected by the main dispatch."""

import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path


REPO = "juacker/rowtrail"
ARCHIVE = "rowtrail-linux-x86_64.tar.gz"
STABLE = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def api(path, *args):
    return json.loads(output("gh", "api", f"repos/{REPO}/{path}", *args))


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def release_state(tag, resume):
    refs = output("git", "ls-remote", "--refs", "--tags", f"https://github.com/{REPO}.git", "v*")
    target = None
    for line in refs.splitlines():
        sha, ref = line.split("\t")
        existing = ref.removeprefix("refs/tags/v")
        if resume and ref == f"refs/tags/{tag}":
            target = sha
        elif STABLE.fullmatch(existing):
            require(tuple(map(int, existing.split("."))) < tuple(map(int, tag[1:].split("."))),
                    f"Tag v{existing} already exists at or above {tag}.")
    pages = api("releases?per_page=100", "--paginate", "--slurp")
    matches = [r for page in pages for r in page if r["tag_name"] == tag]
    require(not matches or (resume and len(matches) == 1 and matches[0].get("draft")),
            f"Release {tag} already exists. Inspect it before retrying.")
    require(target is None or matches, "Tag exists without the original draft.")
    return (matches[0] if matches else None), target


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_assets(release, expected):
    assets = release["assets"]
    require(len(assets) == len(expected) and {a["name"] for a in assets} == expected.keys(),
            "Release assets differ.")
    for asset in assets:
        verify_asset(asset, expected[asset["name"]])


def verify_asset(asset, expected_digest):
    require(asset["state"] == "uploaded", "Asset upload is incomplete.")
    digest = asset.get("digest")
    if digest is None:
        # GitHub may expose the bytes before it reports their digest.
        with tempfile.TemporaryFile() as downloaded:
            subprocess.run(["gh", "api", f"repos/{REPO}/releases/assets/{asset['id']}",
                            "-H", "Accept: application/octet-stream"], stdout=downloaded, check=True)
            downloaded.seek(0)
            digest = "sha256:" + hashlib.file_digest(downloaded, "sha256").hexdigest()
    require(digest == expected_digest, f"Digest differs for {asset['name']}.")


def stage_source(sha, *, remove=False):
    # GitHub must know the child before a draft can target its SHA. Never replace a ref.
    ref = f"refs/heads/release-staging/{int(os.environ['GITHUB_RUN_ID'])}"
    remote = f"https://github.com/{REPO}.git"
    git = ("git", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential")
    existing = output(*git, "ls-remote", "--refs", remote, ref)
    require(not existing or existing == f"{sha}\t{ref}", "Staging branch points to another commit.")
    if remove and existing:
        output(*git, "push", f"--force-with-lease={ref}:{sha}", remote, f":{ref}")
    elif not remove and not existing:
        output(*git, "push", f"--force-with-lease={ref}:", remote, f"{sha}:{ref}")


def publish(tag, sha, draft, target):
    archive = Path("dist", ARCHIVE)
    checksum = archive.with_suffix(".gz.sha256")

    expected = {p.name: "sha256:" + sha256(p) for p in (archive, checksum)}
    require(checksum.read_bytes() == f"{expected[ARCHIVE][7:]}  {ARCHIVE}\n".encode(),
            "Checksum does not match the archive.")
    # Reruns keep the run ID. The checksum file binds its own bytes and the archive.
    draft_name = f"{tag} run {os.environ['GITHUB_RUN_ID']} {expected[checksum.name]}"
    if draft is None:
        stage_source(sha)
        print(f"Creating draft named {draft_name}", flush=True)
        draft = api("releases", "-f", f"tag_name={tag}", "-f", f"target_commitish={sha}",
                    "-f", f"name={draft_name}", "-F", "draft=true", "-F", "generate_release_notes=true")
    require(draft["draft"] and not draft["prerelease"] and draft["name"] == draft_name
            and draft["tag_name"] == tag and draft["target_commitish"] == sha,
            "Draft differs from the original run, commit or artifact.")
    require(target is None or target == sha, "Existing tag target differs.")
    path = f"releases/{draft['id']}"
    upload_url = draft["upload_url"].split("{", 1)[0]
    require(upload_url == f"https://uploads.github.com/repos/{REPO}/{path}/assets",
            "Unexpected draft upload URL.")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
        print(f"Draft `{draft['id']}` for `{tag}` at `{sha}`.\n", file=summary)
        for name, digest in expected.items():
            print(f"- `{name}` `{digest}`", file=summary)
    uploaded = set()
    starters = []
    names = [a["name"] for a in draft["assets"]]
    require(len(names) == len(set(names)) and set(names) <= expected.keys(), "Unexpected draft assets.")
    for asset in draft["assets"]:
        name = asset["name"]
        if asset["state"] == "starter":
            starters.append(asset["id"])
        else:
            verify_asset(asset, expected[name])
            uploaded.add(name)
    require(target is None or uploaded == expected.keys(), "Tagged draft is incomplete.")
    for asset_id in starters:
        output("gh", "api", "-X", "DELETE", f"repos/{REPO}/releases/assets/{asset_id}")
    for asset in (archive, checksum):
        if asset.name in uploaded:
            continue
        output("gh", "api", "-X", "POST", f"{upload_url}?name={asset.name}",
               "-H", "Content-Type: application/octet-stream", "--input", str(asset))
    staged = api(path)
    require(staged["draft"] and not staged["prerelease"] and staged["tag_name"] == tag
            and staged["name"] == draft_name and staged["target_commitish"] == sha, "Draft target changed.")
    verify_assets(staged, expected)
    # Creating the ref fails if another publisher took this tag during the build.
    if target is None:
        ref = api("git/refs", "-f", f"ref=refs/tags/{tag}", "-f", f"sha={sha}")
        require(ref["object"]["sha"] == sha, "Tag target differs.")
    stage_source(sha, remove=True)
    released = api(path, "-X", "PATCH", "-F", "draft=false", "-f", f"name={tag}", "-f", "make_latest=true")
    require(not released["draft"] and not released["prerelease"] and released["tag_name"] == tag
            and released["target_commitish"] == sha, "Published release target differs.")
    verify_assets(released, expected)
    require(api(f"git/ref/tags/{tag}")["object"]["sha"] == sha, "Published tag target differs.")
    with open(os.environ["GITHUB_OUTPUT"], "a") as outputs:
        print(f"archive_digest={expected[ARCHIVE]}", file=outputs)
    print(released["html_url"])


def main():
    version = os.environ["VERSION"]
    sha = os.environ["GITHUB_SHA"]
    require(STABLE.fullmatch(version), "Expected a stable MAJOR.MINOR.PATCH version.")
    tag = "v" + version
    if sys.argv[1] == "check":
        require(output("git", "rev-parse", "HEAD") == sha, "Checkout differs from dispatch SHA.")
        release_state(tag, resume=False)
    elif sys.argv[1] == "publish":
        require(output("git", "show", "-s", "--format=%P", "HEAD") == sha,
                "Release commit must be a direct child of the dispatched commit.")
        sha = os.environ["RELEASE_SHA"]
        require(output("git", "rev-parse", "HEAD") == sha, "Checkout differs from tested release SHA.")
        with open("Cargo.toml", "rb") as manifest:
            require(tomllib.load(manifest)["workspace"]["package"]["version"] == version,
                    "Release source version differs from the requested version.")
        draft, target = release_state(tag, resume=int(os.environ["GITHUB_RUN_ATTEMPT"]) > 1)
        publish(tag, sha, draft, target)
    else:
        raise SystemExit("Expected check or publish.")


if __name__ == "__main__":
    main()
