#!/bin/sh
# Build a fresh archive so rebuilding cannot retain entries from an older ZIP.
set -eu
cd "$(dirname "$0")/.."
tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/feishu-package.XXXXXX")
trap 'rm -f "$tmpdir/bundle.zip" "$tmpdir/scf_bootstrap"; rmdir "$tmpdir"' EXIT
install -m 755 scf_bootstrap "$tmpdir/scf_bootstrap"
(cd "$tmpdir" && zip -q bundle.zip scf_bootstrap)
zip -q "$tmpdir/bundle.zip" app.js worker.js package.json \
  src/card-action-queue.js src/cards.js src/config.js src/domain.js src/feishu.js \
  src/repository.js src/server.js src/ticket-service.js src/time.js \
  docs/使用教程.md docs/字段与部署.md docs/系统运转逻辑.md docs/运维与故障排查.md \
  docs/版本变更与已修复问题.md docs/1.1.11修复与验收.md docs/1.1.12自动关闭与部署.md
if [ "${INCLUDE_LEGACY_CONFIRMATION_BOUNDS:-0}" = 1 ]; then
  zip -q "$tmpdir/bundle.zip" src/legacy-confirmation-bounds.json
fi
mv -f "$tmpdir/bundle.zip" feishu-ticket-system-lite.zip
