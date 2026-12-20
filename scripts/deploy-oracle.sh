#!/usr/bin/env bash
# Installed on Oracle as the forced command for the Pile deploy key.
set -euo pipefail
umask 077
cd "$HOME/pile"
exec 9>.deploy.lock
flock -w 120 9

if [[ ! ${SSH_ORIGINAL_COMMAND:-} =~ ^deploy\ ([0-9a-f]{40})\ (sha256:[0-9a-f]{64})$ ]]; then
  echo "Expected deploy <commit> <image digest>" >&2
  exit 2
fi
revision=${BASH_REMATCH[1]}
digest=${BASH_REMATCH[2]}
repo=ghcr.io/m00nlygreat/pile
compose=docker-compose.yml
previous=$(podman inspect pile --format '{{.Image}}')
test -s pile.env
podman unshare test -s data/pile.sqlite
podman network exists m00n_default

# Resolve the multi-platform digest to the local ARM64 image before downtime.
next=$(podman pull --quiet "$repo@$digest")
[[ $(podman image inspect "$next" --format '{{index .Labels "org.opencontainers.image.revision"}}') == "$revision" ]]
image="$repo:sha-$revision"
podman tag "$next" "$image"

healthy() {
  local expected=$1
  for attempt in {1..30}; do
    if [[ $(podman inspect pile --format '{{.Image}}' 2>/dev/null) == "$expected" ]] &&
       [[ $(curl -s --max-time 4 --resolve p.m00n.pro:443:127.0.0.1 \
         -o /dev/null -w '%{http_code}' https://p.m00n.pro/) == 200 ]] &&
       podman exec pile node -e 'const db = new (require("node:sqlite").DatabaseSync)(process.env.PILE_DB_PATH, {readOnly:true}); db.prepare("SELECT 1 FROM items LIMIT 1").get()' 2>/dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}

if [[ "$previous" == "$next" ]] && healthy "$next"; then
  echo "Pile already runs $revision"
  exit 0
fi

# podman-compose can print expanded environment values, so keep its output private.
recreate() {
  podman-compose -p pile -f "$compose" up -d --no-deps --force-recreate pile >deploy.log 2>&1
}
rollback() {
  trap - EXIT
  echo "Deployment failed. Restoring the previous Pile image." >&2
  cp backups/previous-compose.yml "$compose"
  if recreate && healthy "$previous"; then
    echo "Previous image restored." >&2
  else
    echo "Rollback failed. Check ~/pile/deploy.log on Oracle." >&2
  fi
  exit 1
}

grep -Eq '^    image: ghcr\.io/m00nlygreat/pile:' "$compose"
older=$(sed -n 's/^    image: //p' backups/previous-compose.yml 2>/dev/null || true)
cp "$compose" backups/previous-compose.yml
sed "s|^    image: ghcr.io/m00nlygreat/pile:.*|    image: $image|" "$compose" >compose.next
trap rollback EXIT
mv compose.next "$compose"
recreate
healthy "$next"
trap - EXIT
echo "Verified Pile $revision via HTTPS and SQLite."

# Retain the previous release and leave other repositories and services alone.
if [[ "$older" == "$repo:sha-"* && "$older" != "$image" ]] &&
   ! grep -Fxq "    image: $older" backups/previous-compose.yml; then
  podman image rm "$older" >/dev/null || echo "Could not remove old Pile tag." >&2
fi
