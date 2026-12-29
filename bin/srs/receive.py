import json
import os
import re
import stat
import sys
import time
from pathlib import Path

os.chdir(sys.argv[1])
groups = {}
for p in Path(".").iterdir():
    m = re.fullmatch(
        r"([A-Za-z0-9-]+)_(\d{1,4})_Shared Documents~SRS~Phase_2~(.+\.md)", p.name, re.I
    )
    if not m or not stat.S_ISREG(p.lstat().st_mode):
        continue
    groups.setdefault(m.groups()[:2], []).append((p, m[3]))
if not groups:
    print(json.dumps({"waiting": "No uploads"}))
    sys.exit()
run, count = max(groups, key=lambda k: max(p.stat().st_mtime for p, _ in groups[k]))
batch = groups[run, count]
if (
    len(batch) != int(count)
    or time.time() - max(p.stat().st_mtime for p, _ in batch) < 25
):
    print(json.dumps({"waiting": f"{len(batch)}/{count}"}))
    sys.exit()
if int(count) >= 500:
    raise SystemExit("Listing may be truncated")
files = {}
for p, rel in batch:
    if "archive" in rel.lower().split("~") or rel.startswith("00_My Keys~"):
        continue
    if not re.fullmatch(r"[0-9]{2}_[\w &-]+~SIT_SRS_UC_[\w.-]+\.md", rel, re.I):
        raise ValueError(rel)
    with open(os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        data = f.read(2000000)
    if not data or len(data) >= 2000000:
        raise ValueError(rel)
    files[rel.replace("~", "/")] = data.decode("utf-8-sig")
print(json.dumps(dict(run=run, files=files)))
if "--prune" not in sys.argv:
    sys.exit()
for k, group in groups.items():
    if k != (run, count):
        for p, _ in group:
            if time.time() - p.stat().st_mtime > 3 * 86400:
                p.unlink()
