#!/usr/bin/env bash
# Stamp a release version across every version-carrying file, replicating what
# release-please would write. Used by the custom release flow:
#   - prepare-release.yaml: stamp main (RC -> stable) for the "release:" PR
#   - deploy.yml: stamp an RC checkout so artifacts build as the stable version
#   - hotfix-release.yaml: stamp a hotfix checkout as the stable version
#
# Usage: scripts/stamp-version.sh <target-version>   e.g. 0.1.67
#
# It replaces the CURRENT version (read from version.txt) with <target-version>
# only in the ARK-owned version fields declared by release-please in
# .github/release-please-config.json (packages["."].extra-files), applying a
# typed, field-scoped edit per entry. This never touches dependency versions,
# lockfiles, or go.sum - an earlier blanket text replace corrupted dependencies
# whose version contained the project version (e.g. CURRENT=0.2.0 rewrote a
# locked open@10.2.0 to a nonexistent 10.2.1). The two files release-please
# handles specially are handled here too:
#   - docs/content/operations-guide/build-pipelines.mdx  (holds the PREVIOUS
#     stable version, stamped via its "current:" marker line)
#   - .github/release-please-manifest.json               (authoritative source)
set -euo pipefail

TARGET="${1:?usage: stamp-version.sh <target-version>}"
MDX="docs/content/operations-guide/build-pipelines.mdx"
MANIFEST=".github/release-please-manifest.json"
CONFIG=".github/release-please-config.json"

CURRENT="$(tr -d '[:space:]' < version.txt)"

# Typed, field-scoped stamping driven by the release-please config's extra-files.
CUR="$CURRENT" TGT="$TARGET" CFG="$CONFIG" MDX="$MDX" python3 <<'PY'
import json, os, re

cur = os.environ["CUR"]
tgt = os.environ["TGT"]
cfg = os.environ["CFG"]
mdx = os.environ["MDX"]
cur_re = re.escape(cur)

extra = []
if cur != tgt:
    with open(cfg, encoding="utf-8") as f:
        extra = json.load(f)["packages"]["."]["extra-files"]

def edit(path, pattern, repl=None):
    with open(path, encoding="utf-8") as f:
        s = f.read()
    repl = repl if repl is not None else (lambda m: m.group(1) + tgt + m.group(2))
    s2, n = re.subn(pattern, repl, s)
    if n:
        with open(path, "w", encoding="utf-8") as f:
            f.write(s2)

def stamp_json(path, jsonpath):
    key = re.escape(jsonpath.split(".")[-1])
    edit(path, r'("%s"[ \t]*:[ \t]*")%s(")' % (key, cur_re))

def stamp_toml(path, _jsonpath):
    edit(path, r'(?m)^(version[ \t]*=[ \t]*")%s(")' % cur_re)

def stamp_yaml(path, jsonpath):
    key = re.escape(jsonpath.lstrip("$."))
    edit(path, r'(?m)^(%s:[ \t]*["\']?)%s(["\']?[ \t]*(?:#.*)?)$' % (key, cur_re))

def stamp_generic(path):
    with open(path, encoding="utf-8") as f:
        s = f.read()
    if s.strip() == cur:
        with open(path, "w", encoding="utf-8") as f:
            f.write(s.replace(cur, tgt, 1))
        return
    out, changed = [], False
    for line in s.splitlines(keepends=True):
        if "x-release-please-version" in line and cur in line:
            out.append(line.replace(cur, tgt))
            changed = True
        else:
            out.append(line)
    if changed:
        with open(path, "w", encoding="utf-8") as f:
            f.write("".join(out))

for e in extra:
    t, p, jp = e.get("type"), e.get("path"), e.get("jsonpath", "")
    if not p or not os.path.exists(p) or p == mdx:
        continue
    if t == "json":
        stamp_json(p, jp)
    elif t == "toml":
        stamp_toml(p, jp)
    elif t == "yaml":
        stamp_yaml(p, jp)
    elif t == "generic":
        stamp_generic(p)
PY

# Stable-config-only doc: stamp the version on its "current:" marker line,
# regardless of which previous version it currently holds.
if [ -f "$MDX" ]; then
  TGT="$TARGET" perl -i -pe 's/(current: )\d+\.\d+\.\d+(-rc\.\d+)?/$1$ENV{TGT}/' "$MDX"
fi

# Authoritative manifest.
python3 - "$TARGET" "$MANIFEST" <<'PY'
import json, sys
target, path = sys.argv[1], sys.argv[2]
d = json.load(open(path))
d["."] = target
json.dump(d, open(path, "w"), indent=2)
open(path, "a").write("\n")
PY

echo "Stamped version -> ${TARGET} (from ${CURRENT})"
