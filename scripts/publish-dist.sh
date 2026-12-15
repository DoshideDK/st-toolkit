#!/usr/bin/env bash
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

REMOTE="${1:-origin}"
REMOTE_URL="$(git remote get-url "$REMOTE")"

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "[publish-dist] 工作区存在未提交改动，请先提交或暂存后再发布 dist。" >&2
  exit 1
fi

SHORT_SHA="$(git rev-parse --short HEAD)"
AUTHOR_NAME="$(git config user.name)"
AUTHOR_EMAIL="$(git config user.email)"

STK_BUILD_ID="$SHORT_SHA" pnpm run --silent build
node --check dist/index.js

TMP_GIT="$(mktemp -d)"
trap 'rm -rf "$TMP_GIT"' EXIT

git --git-dir="$TMP_GIT" init -q -b dist
if git --git-dir="$TMP_GIT" fetch -q --depth=1 "$REMOTE_URL" dist 2>/dev/null; then
  git --git-dir="$TMP_GIT" update-ref refs/heads/dist FETCH_HEAD
fi

git --git-dir="$TMP_GIT" --work-tree="$ROOT/dist" add -A
if git --git-dir="$TMP_GIT" diff --cached --quiet; then
  echo "[publish-dist] dist 无变化，跳过推送。"
  exit 0
fi

GIT_AUTHOR_NAME="$AUTHOR_NAME" \
GIT_AUTHOR_EMAIL="$AUTHOR_EMAIL" \
GIT_COMMITTER_NAME="$AUTHOR_NAME" \
GIT_COMMITTER_EMAIL="$AUTHOR_EMAIL" \
  git --git-dir="$TMP_GIT" --work-tree="$ROOT/dist" commit -q -m "build: publish dist from ${SHORT_SHA}"

STK_PUBLISHING_DIST=1 git --git-dir="$TMP_GIT" push --no-verify "$REMOTE_URL" dist:dist
echo "[publish-dist] 已发布 dist (${SHORT_SHA}) -> ${REMOTE}/dist"
