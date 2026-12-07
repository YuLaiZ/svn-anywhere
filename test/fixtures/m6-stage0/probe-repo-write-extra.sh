#!/bin/bash
# 仓库写入的补充探针：在已运行的本地 Docker SVN 测试矩阵上补三组主探针没有
# 取准的证据，外加 HTTP 样例的文件锁形态。只访问 127.0.0.1；凭据显式传入且
# 禁止缓存，不读写系统 Keychain。矩阵须已启动（svn114 9141、svn16 9061）。
source "$(dirname "$0")/env.sh"
use_cfg repo-write-extra
export OUT_DIR="$WORK_DIR/out/v3x"
ROOT="$WORK_DIR/v3x"
rm -rf "$ROOT"; mkdir -p "$OUT_DIR" "$ROOT/msg"
U="http://127.0.0.1:9141/svn/test"
U6="http://127.0.0.1:9061/svn/test"
CRED=(--username matrixtest --password test-pass-123)
RO=(--username rotest --password ro-pass-123)
msg() { printf '%s' "$2" > "$ROOT/msg/$1.txt"; }

head_of() { s info --show-item revision "${CRED[@]}" "$1@"; }
# cp <tag> <base> <srcRev> <srcUrl> <dstUrl> [extra cred...]
mucc() {
  local tag=$1 base=$2 rev=$3 src=$4 dst=$5; shift 5
  run "$tag" sm "${CRED[@]}" --file "$ROOT/msg/m.txt" --revision "$base" -- cp "$rev" "$src" "$dst"
}

printf 'probe\n' > "$ROOT/msg/m.txt"

for pair in "114 $U" "6 $U6"; do
  set -- $pair; S=$1; BASEURL=$2
  # Y1 目标已存在且 BASE 就是当前 HEAD
  B=$(head_of "$BASEURL")
  mucc "y1-create-$S" "$B" 3 "$BASEURL/trunk" "$BASEURL/tags/m6x-exists"
  B=$(head_of "$BASEURL")
  mucc "y1-exists-$S" "$B" 3 "$BASEURL/trunk" "$BASEURL/tags/m6x-exists"
  # Y2 确认后受影响路径被修改：目标在 BASE 时已存在，随后其子树有新提交
  mucc "y2-create-$S" "$B" 3 "$BASEURL/trunk" "$BASEURL/tags/m6x-stale"
  M=$(head_of "$BASEURL")
  s checkout -q "${CRED[@]}" "$BASEURL/tags/m6x-stale" "$ROOT/wc-stale-$S"
  echo "local edit on $S" >> "$ROOT/wc-stale-$S/README.md"
  (cd "$ROOT/wc-stale-$S" && s commit -q "${CRED[@]}" -m "edit stale branch")
  M2=$(head_of "$BASEURL")
  echo "$S: created at r$M, edited -> r$M2"
  run "y2-rm-stale-$S" sm "${CRED[@]}" --file "$ROOT/msg/m.txt" --revision "$M" -- rm "$BASEURL/tags/m6x-stale"
  # 对照：基线为当前 HEAD 时同一删除成功
  run "y2-rm-fresh-$S" sm "${CRED[@]}" --file "$ROOT/msg/m.txt" --revision "$M2" -- rm "$BASEURL/tags/m6x-stale"
  run "y1-cleanup-$S" sm "${CRED[@]}" --file "$ROOT/msg/m.txt" --revision "$(head_of "$BASEURL")" -- rm "$BASEURL/tags/m6x-exists"
done

# Y3 svnmucc 是否读取认证缓存：隔离配置目录禁用 Keychain、允许明文缓存。
CFG=$ROOT/cfg-simple; mkdir -p "$CFG"
printf '[auth]\npassword-stores =\n' > "$CFG/config"
printf '[global]\nstore-plaintext-passwords = yes\nstore-auth-creds = yes\n' > "$CFG/servers"
run_raw y3-warm "$M6_SVN" --config-dir "$CFG" --non-interactive "${CRED[@]}" info --xml "$U/trunk@"
echo "passtype=$(awk '/^K /{getline k} /^V /{getline v; if (k=="passtype") print v}' "$CFG"/auth/svn.simple/* 2>/dev/null | head -1)" > "$OUT_DIR/y3-cache.txt"
run_raw y3-svn-cached "$M6_SVN" --config-dir "$CFG" --non-interactive info --xml "$U/trunk@"
B=$(head_of "$U")
run_raw y3-mucc-cached "$M6_SVNMUCC" --config-dir "$CFG" --non-interactive --file "$ROOT/msg/m.txt" --revision "$B" -- cp 3 "$U/trunk" "$U/tags/m6x-cache"
run "y3-cleanup" sm "${CRED[@]}" --file "$ROOT/msg/m.txt" --revision "$(head_of "$U")" -- rm "$U/tags/m6x-cache"

# Y4 HTTP 样例的文件锁
s checkout -q "${CRED[@]}" "$U/trunk" "$ROOT/wc-lock"
F="$ROOT/wc-lock/README.md"; FU="$U/trunk/README.md"
run y4-lock s "${CRED[@]}" lock -m "http lock" "$F"
run y4-local s info --xml "${CRED[@]}" "$F"
run y4-remote s info --xml "${CRED[@]}" "$FU@"
run y4-ro-read-lock s "${RO[@]}" info --xml "$FU@"
run y4-ro-lock-other s "${RO[@]}" lock -m "ro tries" "$ROOT/wc-lock/src/hello.txt"
run y4-ro-steal s "${RO[@]}" unlock --force "$F"
run y4-remote-after-ro s info --xml "${CRED[@]}" "$FU@"
run y4-mt-lock-stale s "${CRED[@]}" lock -m "again" "$F"
run y4-mt-unlock s "${CRED[@]}" unlock --force "$F"
s checkout -q "${CRED[@]}" "$U6/trunk" "$ROOT/wc-lock6"
F6="$ROOT/wc-lock6/README.md"
run y4v1-lock s "${CRED[@]}" lock -m "httpv1 lock" "$F6"
run y4v1-local s info --xml "${CRED[@]}" "$F6"
run y4v1-remote s info --xml "${CRED[@]}" "$U6/trunk/README.md@"
run y4v1-unlock s "${CRED[@]}" unlock "$F6"

echo "##### Y1 / Y2"
for t in y1-create-114 y1-exists-114 y2-create-114 y2-rm-stale-114 y2-rm-fresh-114 y1-create-6 y1-exists-6 y2-rm-stale-6 y2-rm-fresh-6; do
  echo "--- $t rc=$(cat "$OUT_DIR/$t.rc")"; head -2 "$OUT_DIR/$t.out"; head -3 "$OUT_DIR/$t.err"
done
echo "##### Y3"; cat "$OUT_DIR/y3-cache.txt"
for t in y3-warm y3-svn-cached y3-mucc-cached; do echo "--- $t rc=$(cat "$OUT_DIR/$t.rc")"; head -2 "$OUT_DIR/$t.err"; grep -c '<entry' "$OUT_DIR/$t.out" | sed 's/^/entry数=/'; done
echo "##### Y4"
for t in y4-lock y4-ro-read-lock y4-ro-lock-other y4-ro-steal y4-mt-lock-stale y4v1-lock; do echo "--- $t rc=$(cat "$OUT_DIR/$t.rc")"; cat "$OUT_DIR/$t.out" | head -3; cat "$OUT_DIR/$t.err" | head -3; done
echo "--- y4-remote lock 段"; awk '/<lock>/,/<\/lock>/' "$OUT_DIR/y4-remote.out"
echo "--- y4v1-remote lock 段"; awk '/<lock>/,/<\/lock>/' "$OUT_DIR/y4v1-remote.out"
echo "--- y4-ro-read-lock lock 段"; awk '/<lock>/,/<\/lock>/' "$OUT_DIR/y4-ro-read-lock.out"
echo "--- y4-local entry 属性行"; grep -A6 '<entry' "$OUT_DIR/y4-local.out" | head -8
