"""Retain only named CI receipts in the operator's dedicated private Linux spool."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import time

MIB = 1024 * 1024
REPORTS = {
    "audit": ["audit-durability.json"],
    "integrity": ["evidence-integrity.json"],
    "child": ["child-mcp-compatibility.json"],
    "third-party": ["child-mcp-third-party.json"],
    "soak": ["runtime-soak-smoke/evidence.jsonl", "runtime-soak-smoke/summary.json"],
    "volume": ["runtime-soak-volume.json"],
    "governance": ["local-governance.json"],
}
SCREEN = re.compile(r"ff-visual-[a-z-]+\.(desktop|mobile)\.(actual|diff)\.png")


def require(condition):
    if not condition:
        raise ValueError("unsafe or missing CI evidence")


def private_dir(path):
    info = path.lstat()
    require(path.is_absolute() and path.resolve(strict=True) == path and
            stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and
            stat.S_IMODE(info.st_mode) == 0o700)
    return info


def regular_file(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and
            info.st_uid == os.geteuid() and 0 < info.st_size <= 16 * MIB)
    return info.st_size


def occupied(root):
    # Refuse overdue, non-dedicated or full storage. Never prune owner files.
    total = 0
    for count, entry in enumerate(root.iterdir(), start=1):
        private_dir(entry)
        require(count < 256 and time.time() - entry.stat().st_mtime < 14 * 86400)
        require(re.fullmatch(r"[a-f0-9]{40}-[0-9]+-[0-9]+-[a-z-]+", entry.name))
        for n, file in enumerate(entry.iterdir(), start=1):
            require(n <= 23)
            total += regular_file(file)
    return total


def sources(scope, workspace, temp, run, attempt):
    if scope == "vsix":
        return [temp / "folderforge-remote-ssh-0.1.0.vsix"]
    if scope == "visual":
        directory = temp / f"folderforge-visual-{run}-{attempt}"
        images = []
        for file in directory.iterdir():
            if SCREEN.fullmatch(file.name):
                images.append(file)
                require(len(images) <= 22)
        require(images)
        return sorted(images)
    return [workspace / ".folderforge-ci" / name for name in REPORTS[scope]]


def spool(scope):
    # Only the seven core Linux receipts accept an explicit service-level setup.
    # GitHub expands missing vars to ""; never interpret that as the checkout.
    configured = os.environ.get("FF_CI_EVIDENCE_DIR", "")
    core = scope == "--preflight" or scope in REPORTS
    service = os.environ.get("FF_CI_RUNNER_EVIDENCE_DIR", "") if core else ""
    if not configured and not service:
        hint = " or runner service FF_CI_RUNNER_EVIDENCE_DIR" if core else ""
        sys.exit("::error::Missing private CI spool. Set Actions variable FF_CI_EVIDENCE_DIR" +
                 hint + " to a pre-provisioned private directory (docs/ci-runner-inventory.md).")
    if configured and service and configured != service:
        sys.exit("::error::Conflicting CI evidence directories. Check Actions and runner service settings.")
    root = Path(configured or service)
    info = private_dir(root)
    workspace = Path(os.environ["GITHUB_WORKSPACE"]).resolve(strict=True)
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    for other in (workspace, temp):
        require(root != other and root not in other.parents and other not in root.parents)
    # Bind path and directory identity before repository build/test steps. Never
    # put the service path in GITHUB_OUTPUT or accept a later GITHUB_ENV redirect.
    pin = hashlib.sha256(os.fsencode(root) + f":{info.st_dev}:{info.st_ino}".encode()).hexdigest()
    if scope == "--preflight":
        require(os.access(root, os.W_OK | os.X_OK))
        lock = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fcntl.flock(lock, fcntl.LOCK_SH)
            require(os.path.samestat(info, os.fstat(lock)))
            require(occupied(root) < 256 * MIB)
        finally:
            os.close(lock)
        print("spool_sha256=" + pin)
        sys.exit(0)
    expected = os.environ.get("FF_CI_EVIDENCE_PIN")
    if core and (service or expected is not None or os.environ.get("GITHUB_ACTIONS") == "true"):
        require(expected == pin)
    return root, info, workspace, temp


def main(scope):
    os.umask(0o077)
    root, info, workspace, temp = spool(scope)
    sha = os.environ["GITHUB_SHA"]
    run = os.environ["GITHUB_RUN_ID"]
    attempt = os.environ["GITHUB_RUN_ATTEMPT"]
    require(re.fullmatch("[0-9a-f]{40}", sha))
    require(all(re.fullmatch("[1-9][0-9]{0,19}", s) for s in (run, attempt)))
    inputs = sources(scope, workspace, temp, run, attempt)
    files = {}
    size = 0
    for src in inputs:
        require(src.resolve(strict=True) == src)
        length = regular_file(src)
        size += length
        require(size <= 64 * MIB)
        with src.open("rb") as handle:
            data = handle.read(length + 1)
        require(len(data) == length)
        files[src.name] = data

    manifest = {"sha": sha, "run": run, "attempt": attempt, "scope": scope,
                "files": {name: {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
                          for name, data in files.items()}}
    receipt = json.dumps(manifest, sort_keys=True).encode() + b"\n"
    target = root / f"{sha}-{run}-{attempt}-{scope}"
    lock = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        require(os.path.samestat(info, os.fstat(lock)))
        require(occupied(root) + size + len(receipt) <= 256 * MIB)
        require(not target.exists())
        # A failed partial write is not a receipt and blocks reuse until inspected.
        pending = Path(tempfile.mkdtemp(prefix=".incomplete-", dir=root))
        for name, data in {**files, "manifest.json": receipt}.items():
            file = pending / name
            with file.open("xb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            require(file.read_bytes() == data)
        pending_fd = os.open(pending, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(pending_fd)
        finally:
            os.close(pending_fd)
        pending.rename(target)
        os.fsync(lock)
    finally:
        os.close(lock)
    print("Local CI receipt:", target.name, "files:", len(files),
          "manifest SHA256:", hashlib.sha256(receipt).hexdigest())


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (KeyError, IndexError, ValueError, OSError, RuntimeError):
        sys.exit("Local CI evidence unavailable. Check producer, private spool and retention limits.")
