#!/usr/bin/env python3
"""Prepare the offline Node.js payload without running any downloaded code.

python -I -B scripts/prepare-runtimes.py --out <new-directory>
Use --verify-only to recheck the payload offline. To rebuild from a local
copy of the official archives and SHASUMS256.txt, add --archives <directory>.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
import zipfile

MANIFEST = Path(__file__).with_name("node-runtimes.json")
PLATFORMS = ("win-x64", "darwin-arm64", "darwin-x64")
SUMS = "SHASUMS256.txt"
CHUNK = 1024 * 1024


def require(ok, message):
    if not ok:
        raise ValueError(message)


def read_manifest():
    data = json.loads(MANIFEST.read_text(encoding="utf-8"))
    version = data["version"]
    require(re.fullmatch(r"24\.\d+\.\d+", version), "Invalid Node.js version")
    base = f"https://nodejs.org/download/release/v{version}/"
    require(data["baseUrl"] == base, "Unexpected Node.js release URL")
    require(set(data["platforms"]) == set(PLATFORMS), "Unexpected Node.js platforms")
    pins = [data["checksumsSha256"], data["licenseSha256"]]
    for target in PLATFORMS:
        entry = data["platforms"][target]
        win = target == "win-x64"
        expected = f"node-v{version}-{target}" + (".zip" if win else ".tar.gz")
        require(entry["archive"] == expected, f"Unexpected archive for {target}")
        require(entry["file"] == target + ("/node.exe" if win else "/node"), "Invalid output name")
        require(0 < entry["size"] <= 256 * CHUNK, f"Invalid size for {target}")
        pins.extend([entry["archiveSha256"], entry["sha256"]])
    require(all(re.fullmatch(r"[a-f0-9]{64}", value) for value in pins), "Invalid SHA-256 pin")
    return data


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def check_file(file, expected, size=None):
    meta = file.lstat()
    require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1, f"Not a plain file: {file.name}")
    if size is not None:
        require(meta.st_size == size, f"Size mismatch for {file.name}")
    digest = hashlib.sha256()
    with file.open("rb") as source:
        for block in iter(lambda: source.read(CHUNK), b""):
            digest.update(block)
    require(digest.hexdigest() == expected, f"SHA-256 mismatch for {file.name}")


def obtain(data, temp, archives, name, expected):
    """Check each archive before opening it with a decompressor."""
    if archives:
        file = archives / name
    else:
        file = temp / name
        limit = CHUNK if name == SUMS else 128 * CHUNK
        opener = urllib.request.build_opener(NoRedirect)
        base = data["baseUrl"]
        for url in (base + name, base.replace("/download/release/", "/dist/") + name):
            try:
                print(f"Downloading {url}", flush=True)
                with opener.open(url, timeout=90) as response, file.open("wb") as out:
                    require(response.status == 200 and response.url == url, "Unexpected Node.js response")
                    for block in iter(lambda: response.read(CHUNK), b""):
                        require(out.tell() + len(block) <= limit, f"Download too large for {name}")
                        out.write(block)
                break
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                if "/dist/" in url:
                    raise
    check_file(file, expected)
    return file


def unpack(archive, entry, dest):
    """Read exactly two named regular files, never archive-supplied output paths."""
    win = archive.suffix == ".zip"
    prefix = archive.name.removesuffix(".zip" if win else ".tar.gz")
    binary = prefix + ("/node.exe" if win else "/bin/node")
    notice = prefix + "/LICENSE"
    wanted = {binary, notice}
    found = set()
    dest.parent.mkdir()
    package = zipfile.ZipFile(archive) if win else tarfile.open(archive, "r|gz")
    with package:
        for member in package.infolist() if win else package:
            name = member.filename if win else member.name
            if name not in wanted:
                continue
            require(name not in found, f"Duplicate member in {archive.name}")
            found.add(name)
            if win:
                regular = not member.is_dir() and stat.S_IFMT(member.external_attr >> 16) in (0, stat.S_IFREG)
                size = member.file_size
            else:
                regular = member.isreg() and not member.issparse()
                size = member.size
            require(regular, f"Invalid archive member {name}")
            with package.open(member) if win else package.extractfile(member) as source:
                if name == notice:
                    require(0 < size <= 4 * CHUNK, "Invalid license size")
                    license_text = source.read().replace(b"\r\n", b"\n")
                else:
                    require(size == entry["size"], f"Invalid binary size in {archive.name}")
                    with dest.open("xb") as out:
                        for block in iter(lambda: source.read(CHUNK), b""):
                            out.write(block)
    require(found == wanted, f"Missing Node.js binary or LICENSE in {archive.name}")
    check_file(dest, entry["sha256"], entry["size"])
    dest.chmod(0o755)
    return license_text


def payload(data):
    yield "LICENSE", data["licenseSha256"], None
    for entry in data["platforms"].values():
        yield entry["file"], entry["sha256"], entry["size"]


def verify(data, root, allow_missing=False):
    complete = True
    for name, digest, size in payload(data):
        file = root / name
        require(file.parent.resolve() == file.parent, "Linked output directories are not supported")
        if allow_missing and not os.path.lexists(file):
            complete = False
        else:
            check_file(file, digest, size)
    return complete


def prepare(data, root, archives):
    root.mkdir(parents=True, exist_ok=True)
    if verify(data, root, allow_missing=True):
        return
    with tempfile.TemporaryDirectory(dir=root, prefix=".prepare-node-") as folder:
        temp = Path(folder)
        sums = obtain(data, temp, archives, SUMS, data["checksumsSha256"])
        official = {name: sha for sha, name in
                    (line.split() for line in sums.read_text(encoding="ascii").splitlines())}
        for target in PLATFORMS:
            entry = data["platforms"][target]
            name, digest = entry["archive"], entry["archiveSha256"]
            require(official.get(name) == digest, f"Official checksum mismatch for {name}")
            if target == "win-x64":
                require(official.get(entry["file"]) == entry["sha256"], "Official node.exe checksum mismatch")
            archive = obtain(data, temp, archives, name, digest)
            text = unpack(archive, entry, temp / entry["file"])
            require(hashlib.sha256(text).hexdigest() == data["licenseSha256"], "Node.js LICENSE mismatch")
        (temp / "LICENSE").write_bytes(text)
        # Publish only after all platforms and notices have passed. Never replace
        # an existing file or reuse an unverified partial download.
        for name, digest, size in payload(data):
            file = root / name
            file.parent.mkdir(exist_ok=True)
            require(file.parent.resolve() == file.parent, "Linked output directories are not supported")
            if not os.path.lexists(file):
                os.link(temp / name, file)
                (temp / name).unlink()
            check_file(file, digest, size)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--verify-only", action="store_true")
    mode.add_argument("--archives", type=Path)
    args = parser.parse_args()
    data = read_manifest()
    root = args.out.absolute()
    require(root.resolve() == root, "Use a physical output directory")
    if not args.verify_only:
        prepare(data, root, args.archives)
    verify(data, root)
    print(f"Verified Node.js {data['version']} for {', '.join(PLATFORMS)} and LICENSE")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, tarfile.TarError, zipfile.BadZipFile) as error:
        sys.exit(f"Could not prepare Node.js: {error}")
