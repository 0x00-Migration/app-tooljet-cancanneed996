#!/usr/bin/env bash
# Builds runtime/runtime.tar.gz for the ToolJet Dopame OS app.
#
# Everything the app needs at runtime is staged into one tarball:
#   tooljet/    ToolJet CE v4.0.10-lts (server dist, frontend build, plugins, node_modules)
#   node/       Node.js 22.23.4 extracted from the same image (engine pin)
#   redis/      redis-server extracted from the same image
#   postgres/   PostgreSQL 16 from the Ubuntu package (bin + lib + share, incl. citext/pgcrypto)
#   postgrest/  PostgREST v12.0.2 binary
#   glibc/      glibc loader used by patchelf at unpack time (host-agnostic execution)
#   lib/        shared libraries collected with ldd for every bundled binary
#   patchelf    patchelf binary, applied at unpack time to point binaries at glibc/
#
# Environment:
#   CACHE_DIR              download/staging cache (default ~/.cache/tooljet-dopame)
#   FETCH_ONLY=1           only download image layers, then exit
#   TOOLJET_TAG            default v4.0.10-lts
#   PGRST_TAG              default v12.0.2
#   DOCKER_MIRRORS         comma separated registry mirrors
set -euo pipefail

PROJECT=$(cd "$(dirname "$0")/.." && pwd)
CACHE=${CACHE_DIR:-$HOME/.cache/tooljet-dopame}
OUT=$PROJECT/runtime
TOOLJET_REPO=${TOOLJET_REPO:-tooljet/tooljet-ce}
TOOLJET_TAG=${TOOLJET_TAG:-v4.0.10-lts}
PGRST_REPO=${PGRST_REPO:-postgrest/postgrest}
PGRST_TAG=${PGRST_TAG:-v12.0.2}
MIRRORS=${DOCKER_MIRRORS:-https://dockerproxy.net,https://docker.1panel.live,https://docker.1ms.run}
PG_BIN=${PG_BIN:-/usr/lib/postgresql/16}

mkdir -p "$CACHE"/{layers/postgrest,listings,payload}
cd "$CACHE"

log() { printf '==> %s\n' "$*"; }

mirror_list() { IFS=',' read -ra MIRROR_ARR <<<"$MIRRORS"; printf '%s\n' "${MIRROR_ARR[@]}"; }
mirror_list >/dev/null

# registry_get <repo> <path-after-/v2/repo> <accept> <out> ; handles Bearer token dance
registry_get() {
  local repo=$1 rest=$2 accept=$3 out=$4 m code auth token
  while IFS= read -r m; do
    code=$(curl -s -o "$out.tmp" -w '%{http_code}' --max-time 60 \
      -H "Accept: $accept" "$m/v2/$repo/$rest" || true)
    if [ "$code" = 200 ]; then mv "$out.tmp" "$out"; return 0; fi
    if [ "$code" = 401 ]; then
      auth=$(grep -i '^www-authenticate:' "$out.tmp" 2>/dev/null | tr -d '\r' || true)
      local realm svc scope
      realm=$(printf '%s' "$auth" | sed -E 's/.*realm="([^"]+)".*/\1/')
      svc=$(printf '%s' "$auth" | sed -E 's/.*service="([^"]+)".*/\1/')
      scope=$(printf '%s' "$auth" | sed -E 's/.*scope="([^"]+)".*/\1/')
      if [ -n "$realm" ]; then
        token=$(curl -s --max-time 30 "$realm?service=$svc&scope=$scope" | sed -E 's/.*"token":"([^"]+)".*/\1/')
        if [ -n "$token" ] && [ "$token" != "$(cat "$out.tmp")" ]; then
          code=$(curl -s -o "$out.tmp" -w '%{http_code}' --max-time 60 \
            -H "Authorization: Bearer $token" -H "Accept: $accept" "$m/v2/$repo/$rest" || true)
          if [ "$code" = 200 ]; then mv "$out.tmp" "$out"; return 0; fi
        fi
      fi
    fi
  done < <(mirror_list)
  echo "registry_get failed for $repo/$rest" >&2
  return 1
}

dl_blob() { # <repo> <digest> <out> [size]
  local repo=$1 digest=$2 out=$3 size=${4:-0} hex=${2#sha256:} m
  if [ -f "$out" ] && [ "$(sha256sum "$out" | cut -d' ' -f1)" = "$hex" ]; then return 0; fi
  # Tiny metadata layers tend to hang on the large-blob mirrors; ask the small one first.
  local order=("${MIRROR_ARR[@]}")
  if [ "$size" -lt 2097152 ]; then
    order=()
    for m in "${MIRROR_ARR[@]}"; do [ "$m" != "https://dockerproxy.net" ] && order+=("$m"); done
    order+=("https://dockerproxy.net")
  fi
  for attempt in 1 2 3 4 5; do
    for m in "${order[@]}"; do
      # resume across mirrors: try each, keep partial
      curl -4 -sL --connect-timeout 15 --max-time 600 -C - "$m/v2/$repo/blobs/$digest" -o "$out" 2>/dev/null || true
      if [ -f "$out" ] && [ "$(sha256sum "$out" | cut -d' ' -f1)" = "$hex" ]; then return 0; fi
    done
    log "retry $attempt $out"
    sleep 2
  done
  echo "digest mismatch after retries: $out" >&2
  return 1
}

index_manifest() { # <repo> <tag> <out>
  local repo=$1 tag=$2 out=$3 digest
  registry_get "$repo" "manifests/$tag" \
    'application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json' \
    "$out.index"
  digest=$(python3 - "$out.index" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
if "manifests" in d:
    for m in d["manifests"]:
        if m.get("platform",{}).get("architecture")=="amd64":
            print(m["digest"]); break
    else:
        sys.exit("no amd64 manifest")
else:
    print("")
PY
)
  if [ -n "$digest" ]; then
    registry_get "$repo" "manifests/$digest" \
      'application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json' \
      "$out"
  else
    cp "$out.index" "$out"
  fi
  python3 - "$out" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
assert d.get("layers"), "manifest has no layers"
PY
}

layer_list() { # <manifest.json> <dir> <prefix>
  python3 - "$1" "$2" "$3" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
for i,l in enumerate(d["layers"]):
    print(f"{sys.argv[3]} {l['digest']} {sys.argv[2]}/{i:02d}.tar.gz {l['size']}")
PY
}

log "resolving manifests"
index_manifest "$TOOLJET_REPO" "$TOOLJET_TAG" tj-manifest.json
index_manifest "$PGRST_REPO" "$PGRST_TAG" pgrst-manifest.json

log "downloading layers"
layer_list tj-manifest.json layers "$TOOLJET_REPO" > layers.txt
layer_list pgrst-manifest.json layers/postgrest "$PGRST_REPO" >> layers.txt
while read -r repo digest out size; do
  [ -n "$repo" ] || continue
  dl_blob "$repo" "$digest" "$out" "${size:-0}"
done < layers.txt
log "layers ok"

if [ "${FETCH_ONLY:-}" = 1 ]; then
  log "FETCH_ONLY: done"
  exit 0
fi

# ---------------------------------------------------------------------------
rm -rf payload; mkdir -p payload/{tooljet,node/bin,redis/bin,postgres,postgrest/bin,glibc,lib,licenses,patchelf}
P=$CACHE/payload

list_layer() { # <file> -> prints member list once, cached
  local f=$1 l
  l="listings/$(basename "$(dirname "$f")")-$(basename "$f").txt"
  if [ ! -f "$l" ]; then tar -tzf "$f" >"$l"; fi
  echo "$l"
}

tooljet_layers=(layers/*.tar.gz)

log "extracting ToolJet /app"
for f in "${tooljet_layers[@]}"; do
  l=$(list_layer "$f")
  if grep -qE '^(\./)?app/' "$l"; then
    if grep -qE '^\./app/' "$l"; then tar -xzf "$f" -C "$P/tooljet" --strip-components=2 ./app
    else tar -xzf "$f" -C "$P/tooljet" --strip-components=1 app; fi
  fi
done

extract_member() { # <layers glob dir> <member regex> <out-dir> ; extracts first match, stripping its leading path
  local dir=$1 rx=$2 out=$3 f l hit
  for f in "$dir"/*.tar.gz; do
    l=$(list_layer "$f")
    hit=$(grep -E "$rx" "$l" | head -1 || true)
    if [ -n "$hit" ]; then
      local member=${hit#./}
      local strip=$(( $(printf '%s' "$member" | tr -cd '/' | wc -c) ))
      mkdir -p "$out"
      # Prefer the unprefixed selector; GNU tar matches "./x" members with it
      # anyway, while passing "./x" would make tar count the dot as a path
      # component and strip one level too few.
      tar -xzf "$f" -C "$out" --strip-components="$strip" "$member" 2>/dev/null \
        || tar -xzf "$f" -C "$out" --strip-components="$((strip + 1))" "./$member"
      echo "$hit"; return 0
    fi
  done
  return 1
}

log "extracting node"
extract_member layers '^\.?/?usr/(local/)?(lib/nodejs/)?bin/node$' "$P/node/bin" || { echo "node binary not found in image"; exit 1; }
chmod +x "$P/node/bin/node"

log "extracting redis"
if ! extract_member layers '^\.?/?usr/(local/)?bin/redis-server$' "$P/redis/bin"; then
  echo "redis-server not found in image"; exit 1
fi
chmod +x "$P/redis/bin/redis-server"

log "extracting licenses"
extract_member layers '^\.?/?app/LICENSE[^/]*$' "$P/licenses" >/dev/null 2>&1 || true
[ -f "$P/licenses/LICENSE" ] && mv "$P/licenses/LICENSE" "$P/licenses/TOOLJET-AGPL-3.0.txt" || true

log "extracting postgrest"
extract_member layers/postgrest '^\.?/?bin/postgrest$' "$P/postgrest/bin" || { echo "postgrest binary not found"; exit 1; }
chmod +x "$P/postgrest/bin/postgrest"

log "staging PostgreSQL 16 from $PG_BIN"
[ -x "$PG_BIN/bin/postgres" ] || { echo "PostgreSQL 16 not installed ($PG_BIN)"; exit 1; }
# Keep the Debian layout: the server resolves its share/ and lib/ directories
# relative to the compiled bindir suffix (…/16/bin), so the tree has to mirror
# usr/lib/postgresql/16 and usr/share/postgresql/16 under one prefix.
mkdir -p "$P/postgres/usr/lib/postgresql/16" "$P/postgres/usr/share/postgresql"
cp -a "$PG_BIN/bin" "$P/postgres/usr/lib/postgresql/16/bin"
cp -a "$PG_BIN/lib" "$P/postgres/usr/lib/postgresql/16/lib"
cp -a /usr/share/postgresql/16 "$P/postgres/usr/share/postgresql/16"

log "staging patchelf"
if ldd "$(command -v patchelf)" | grep -qvE 'linux-vdso|ld-linux|libc\.so|libm\.so'; then
  echo "warning: system patchelf has extra libs, will bundle them"
fi
cp "$(command -v patchelf)" "$P/patchelf/patchelf"

log "staging glibc loader"
loader=$(readlink -f /lib64/ld-linux-x86-64.so.2)
cp "$loader" "$P/glibc/ld-linux-x86-64.so.2"
chmod +x "$P/glibc/ld-linux-x86-64.so.2"

log "collecting shared libraries (ldd)"
collect_libs() { # <dir>
  local d=$1 so
  while IFS= read -r -d '' elf; do
    file -q "$elf" 2>/dev/null | grep -q 'ELF.*dynamically linked' || continue
    ldd "$elf" 2>/dev/null | awk '/=> \// {print $3} /^\t\// {print $1}' | while read -r so; do
      [ -n "$so" ] && cp -n "$(readlink -f "$so")" "$P/lib/" 2>/dev/null || true
    done
  done < <(find "$d" -type f \( -perm -u+x -o -name '*.so*' \) -print0)
}
collect_libs "$P/node" ; collect_libs "$P/postgres"; collect_libs "$P/redis"; collect_libs "$P/postgrest"; collect_libs "$P/patchelf"
for extra in libnss_files.so.2 libnss_dns.so.2 libnss_compat.so.2 libnsl.so.2 libnsl.so.1 libanl.so.1 libBrokenLocale.so.1 libthread_db.so.1; do
  candidate=$(ls /lib/x86_64-linux-gnu/$extra 2>/dev/null | head -1 || true)
  [ -n "$candidate" ] && cp -n "$(readlink -f "$candidate")" "$P/lib/" || true
done

[ -f /usr/share/doc/postgresql-16/copyright ] && cp /usr/share/doc/postgresql-16/copyright "$P/licenses/postgresql-16.txt" || true
[ -f "$P/postgres/usr/share/postgresql/16/postgresql.conf.sample" ] && echo "postgres staged" || true

node_version=$("$P/node/bin/node" --version 2>/dev/null || echo unknown)
pg_version=$("$P/postgres/usr/lib/postgresql/16/bin/postgres" --version 2>/dev/null || echo unknown)
redis_version=$("$P/redis/bin/redis-server" --version 2>/dev/null | head -1 || echo unknown)
pgrst_version=$("$P/postgrest/bin/postgrest" --version 2>/dev/null || echo unknown)

log "writing manifest"
python3 - "$P/manifest.json" <<PY
import json, sys, time, os
tj = json.load(open("tj-manifest.json"))
pg = json.load(open("pgrst-manifest.json"))
m = {
  "product": "tooljet",
  "tooljet": {
    "image": "$TOOLJET_REPO:$TOOLJET_TAG",
    "manifestDigest": "$(python3 -c 'import json;d=json.load(open("tj-manifest.json"));print(d["config"]["digest"])' 2>/dev/null || echo '')",
    "layers": [l["digest"] for l in tj["layers"]],
  },
  "postgrest": {"image": "$PGRST_REPO:$PGRST_TAG", "layers": [l["digest"] for l in pg["layers"]]},
  "node": "$node_version",
  "postgresql": "$pg_version",
  "redis": "$redis_version",
  "postgrestVersion": "$pgrst_version",
  "builtAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
}
json.dump(m, open(sys.argv[1], "w"), indent=2)
PY

log "size breakdown"
du -sh "$P"/* | sort -h

log "creating runtime.tar.gz"
mkdir -p "$OUT"
tar -C "$P" --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - . | gzip -6n > "$OUT/runtime.tar.gz"
sha256sum "$OUT/runtime.tar.gz" | cut -d' ' -f1 > "$OUT/runtime.sha256"
cp "$P/manifest.json" "$OUT/manifest.json"
ls -lh "$OUT/runtime.tar.gz"
log "done"
