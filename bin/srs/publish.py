import argparse
import ctypes
import datetime
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

scripts = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(prog="figma-handoff srs")
commands = parser.add_subparsers(required=True, dest="command")
sync = commands.add_parser("sync")
status = commands.add_parser("status")
for command in (sync, status):
    command.add_argument("--root", type=Path, default=Path.cwd())
sync.add_argument("--incoming", type=Path)
sync.add_argument("--as-user")
sync.add_argument("--dry-run", action="store_true")
args = parser.parse_args()
project = args.root.resolve(strict=True)
root = project / "sync"
live = project / "srs"
fig = project / "figma/exports"
state = root / "state.json"


def read(p):
    return json.loads(p.read_text())


def uc(name):
    return re.search(r"UC_[A-Z0-9]+_\d+", name).group()


def sha(data):
    return hashlib.sha256(data).hexdigest()


if args.command == "status":
    old = read(live / "manifest.json")
    prev = read(state) if state.exists() else {}
    print(
        json.dumps(
            dict(
                project=old["project"],
                updatedAt=old.get("updatedAt"),
                sections=len(old["sections"]),
                lastBatch=prev,
            ),
            indent=2,
        )
    )
    sys.exit()

# Serialize scheduled and manual invocations, including the first run.
lock = os.open(project, os.O_RDONLY)
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
prev = read(state) if state.exists() else {}
old = read(live / "manifest.json")
inbox = (args.incoming or project / "incoming").absolute()
reader = ["python3", "-I", "-", str(inbox)]
if args.as_user:
    reader = ["sudo", "-n", "-u", args.as_user, "--", *reader]
if not args.dry_run:
    reader.append("--prune")
with (scripts / "receive.py").open() as src:
    batch = json.loads(subprocess.check_output(reader, stdin=src))
if "waiting" in batch:
    print(json.dumps(batch))
    sys.exit()
if not args.dry_run and batch["run"] == prev.get("run"):
    print("Already processed", batch["run"])
    sys.exit()
from PIL import Image

files = batch["files"]
print(batch["run"], len(files), "active documents", flush=True)
missing = set(map(uc, old["sourceFiles"])) - set(map(uc, files))
if not files or missing or len(set(map(uc, files))) != len(files):
    raise ValueError(("missing/duplicate UCs", missing, list(files)))
nodes = next(iter(read(fig / "export-manifest.json")["documents"].values()))["nodes"]
images = {}
for path, md in files.items():
    if len(md) < 500 or md.count("```") % 2:
        raise ValueError(path)
    for code in set(re.findall(r"images/([\w.-]+)\.png", md)):
        rows = re.findall(
            r"(?m)^\|\s*" + re.escape(code) + r"\s*\|[^\n]*?node-id=(\d+-\d+)", md
        )
        if not rows:
            rows = re.findall(
                r"(?<![\w.])" + re.escape(code) + r"(?![\w.-])[^\n]*?node-id=(\d+-\d+)",
                md,
            )
        if len(set(rows)) != 1:
            raise ValueError((path, code, rows))
        node = rows[0].replace("-", ":")
        src = (fig / nodes[node]["path"] / "screenshot.png").resolve()
        if not src.is_relative_to(fig.resolve()):
            raise ValueError(src)
        key = str(Path(path).parent / "images" / (code + ".png"))
        if images.setdefault(key, src) != src:
            raise ValueError(key)
digest = sha(
    json.dumps(
        [files, {k: sha(v.read_bytes()) for k, v in images.items()}], sort_keys=True
    ).encode()
)
new = dict(run=batch["run"], digest=digest, documents=len(files), images=len(images))
if args.dry_run or digest != prev.get("digest"):
    if not args.dry_run:
        root.mkdir(mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=None if args.dry_run else root) as tmp:
        src = Path(tmp) / "source"
        out = Path(tmp) / "srs"
        for name, md in files.items():
            p = src / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(md)
        for name, img in images.items():
            p = src / name
            p.parent.mkdir(parents=True, exist_ok=True)
            with Image.open(img) as im:
                im.resize(
                    (1000, round(im.height * 1000 / im.width)), Image.Resampling.LANCZOS
                ).save(p)
        cmd = [
            sys.executable,
            "-I",
            str(scripts / "normalize_srs.py"),
            "--input",
            str(src),
            "--output",
            str(out),
            "--project",
            old["project"],
            "--title",
            old["title"],
            "--version",
            "per-UC",
            "--updated",
            str(datetime.date.today()),
        ]
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL)
        manifest = read(out / "manifest.json")
        if len(manifest["sections"]) != len(files):
            raise ValueError("section count")
        summaries = {s["sha256"]: s["summary"] for s in old["sections"]}
        idx = (out / "INDEX.md").read_text().splitlines()
        for section in manifest["sections"]:
            summary = summaries.get(section["sha256"], section["title"])
            section["summary"] = summary
            for j, line in enumerate(idx):
                if "](" + section["file"] + ")" in line:
                    idx[j] = " | ".join(
                        line.split(" | ", 4)[:4] + [summary.replace("|", r"\|") + " |"]
                    )
        (out / "INDEX.md").write_text("\n".join(idx) + "\n")
        (out / "manifest.json").write_text(
            json.dumps(manifest, indent=2, ensure_ascii=False) + "\n"
        )
        check = json.loads(subprocess.check_output(cmd + ["--verify-only"]))
        if not check["passed"] or check["assetRefsVerified"] < len(images):
            raise ValueError(check)
        print("verified", check["sectionsVerified"], check["assetRefsVerified"])
        for p in [out, *out.rglob("*")]:
            p.chmod(0o755 if p.is_dir() else 0o644)
        if args.dry_run:
            sys.exit()
        backup = root / ("backup-" + batch["run"])
        if backup.exists():
            raise FileExistsError(backup)
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.renameat2(-100, bytes(out), -100, bytes(live), 2):
            raise OSError(ctypes.get_errno(), "exchange")
        out.rename(backup)
        for p in sorted(
            (
                p
                for p in root.glob("backup-*")
                if (p / "manifest.json").is_file()
                and not p.is_symlink()
                and read(p / "manifest.json").get("project") == old["project"]
            ),
            key=lambda p: p.stat().st_ctime,
            reverse=True,
        )[3:]:
            shutil.rmtree(p)
(root / "state.tmp").write_text(json.dumps(new))
(root / "state.tmp").replace(state)
print(json.dumps(new))
