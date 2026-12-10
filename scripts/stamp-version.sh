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
# Each entry must match at least once; an entry that matches nothing (a drifted
# or reformatted field) fails the run rather than leaving a partial stamp. The
# sole exception is a pure-version file whose version is independent of CURRENT
# (e.g. ark/version.txt), which legitimately has nothing to replace.
CUR="$CURRENT" TGT="$TARGET" CFG="$CONFIG" MDX="$MDX" python3 <<'PY'
import json, os, re, sys

cur = os.environ["CUR"]
tgt = os.environ["TGT"]
cfg = os.environ["CFG"]
mdx = os.environ["MDX"]
cur_re = re.escape(cur)
SEMVER = re.compile(r'^\d+\.\d+\.\d+[^\s]*$')

extra = []
if cur != tgt:
    with open(cfg, encoding="utf-8") as f:
        extra = json.load(f)["packages"]["."]["extra-files"]

def sub_file(path, pattern):
    with open(path, encoding="utf-8") as f:
        s = f.read()
    s2, n = re.subn(pattern, lambda m: m.group(1) + tgt + m.group(2), s)
    if n:
        with open(path, "w", encoding="utf-8") as f:
            f.write(s2)
    return n

def stamp_json(path, jsonpath):
    key = re.escape(jsonpath.split(".")[-1])
    return sub_file(path, r'("%s"[ \t]*:[ \t]*")%s(")' % (key, cur_re))

def stamp_toml(path, _jsonpath):
    return sub_file(path, r'(?m)^(version[ \t]*=[ \t]*")%s(")' % cur_re)

def stamp_yaml(path, jsonpath):
    key = re.escape(jsonpath.lstrip("$."))
    return sub_file(path, r'(?m)^(%s:[ \t]*["\']?)%s(["\']?[ \t]*(?:#.*)?)$' % (key, cur_re))

def stamp_generic(path):
    # Returns (count, independent). independent=True marks a pure-version file
    # whose version differs from CURRENT (no-op is expected, not an error).
    with open(path, encoding="utf-8") as f:
        s = f.read()
    stripped = s.strip()
    if SEMVER.match(stripped):
        if stripped == cur:
            with open(path, "w", encoding="utf-8") as f:
                f.write(s.replace(cur, tgt, 1))
            return 1, False
        return 0, True
    out, n = [], 0
    for line in s.splitlines(keepends=True):
        if "x-release-please-version" in line and cur in line:
            out.append(line.replace(cur, tgt))
            n += 1
        else:
            out.append(line)
    if n:
        with open(path, "w", encoding="utf-8") as f:
            f.write("".join(out))
    return n, False

missed = []
for e in extra:
    t, p, jp = e.get("type"), e.get("path"), e.get("jsonpath", "")
    if not p or p == mdx:
        continue
    if not os.path.exists(p):
        missed.append("%s (file not found)" % p)
        continue
    if t == "json":
        n = stamp_json(p, jp)
    elif t == "toml":
        n = stamp_toml(p, jp)
    elif t == "yaml":
        n = stamp_yaml(p, jp)
    elif t == "generic":
        n, independent = stamp_generic(p)
        if independent:
            continue
    else:
        continue
    if n == 0:
        missed.append(("%s (%s %s)" % (p, t, jp)).rstrip())

if missed:
    sys.stderr.write("stamp-version: expected to stamp %s but matched nothing in:\n" % cur)
    for m in missed:
        sys.stderr.write("  - %s\n" % m)
    sys.exit(1)
PY

# Stable-config-only doc: stamp the version on its "current:" marker line,
# regardless of which previous version it currently holds. Fail if the marker
# is missing so a drifted file does not silently skip the stamp.
if [ -f "$MDX" ]; then
  TGT="$TARGET" perl -i -pe 's/(current: )\d+\.\d+\.\d+(-rc\.\d+)?/$1$ENV{TGT}/' "$MDX"
  if ! grep -q "current: ${TARGET}" "$MDX"; then
    echo "stamp-version: '${MDX}' has no 'current:' marker to stamp to ${TARGET}" >&2
    exit 1
  fi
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
