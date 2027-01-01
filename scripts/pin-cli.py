"""Update the Feishu plugin from reviewed upstream release archives, offline."""
import hashlib
import json
from pathlib import Path
import re
import sys
import tarfile
import zipfile


def digest(data):
    return hashlib.sha256(data).hexdigest()


version, path = sys.argv[1:]
if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
    raise ValueError("Expected a numeric CLI version")
directory = Path(path)
manifest = Path(__file__).resolve().parents[1] / "plugins/orbit-feishu/plugin.json"
plugin = json.loads(manifest.read_text())
checksums = {name: sha for sha, name in
             (line.split() for line in (directory / "checksums.txt").read_text().splitlines() if line.strip())}
targets = {}
for platform, architectures in (("darwin", ["amd64", "arm64"]),
                                ("linux", ["amd64", "arm64", "riscv64"]),
                                ("windows", ["amd64", "arm64"])):
    for arch in architectures:
        fmt = "zip" if platform == "windows" else "tar.gz"
        name = f"lark-cli-{version}-{platform}-{arch}.{fmt}"
        archive = directory / name
        sha = digest(archive.read_bytes())
        if sha != checksums[name]:
            raise ValueError(f"Unexpected digest for {name}")
        if fmt == "zip":
            with zipfile.ZipFile(archive) as package:
                binary = package.read("lark-cli.exe")
        else:
            with tarfile.open(archive) as package:
                binary = package.extractfile("lark-cli").read()
        target = ("win32" if platform == "windows" else platform) + "-" + ("x64" if arch == "amd64" else arch)
        targets[target] = {
            "url": f"https://github.com/larksuite/cli/releases/download/v{version}/{name}",
            "format": fmt,
            "sha256": sha,
            "binarySha256": digest(binary),
        }
plugin["resources"]["tool"].update(version=version, targets=targets)
manifest.write_text(json.dumps(plugin, indent=2) + "\n")
