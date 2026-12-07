#!/bin/bash
# M6 阶段 0 仓库写入探针（v3）：svnmucc 经 HTTP 的分支 / 标签创建与删除行为核验。
#
# 覆盖范围（按段）：
#   W  svnmucc cp/rm 全矩阵：凭据注入位置、同名竞争、基线保护范围、不存在的源/目标、
#      多动作事务原子性、--revision HEAD、含 @ 的目标名、说明文件（空/多行/缺省）、
#      提交回执、删除清理、svn:// 协议对照；四服务端（1.6.17/1.8.10/1.10.4/1.14.5）逐一执行。
#   P  路径授权（仅 1.14 容器）：容器内临时加只读账号与 authz，验证只读账号写/读、
#      日志授权过滤、匿名访问；修改前 docker cp 备份，恢复命令写入 SUMMARY。
#   L  本机 svn / svnmucc 安装定位事实（只读侦察）。
#
# 约束：矩阵仓库与业务仓库其余文件只读；所有 svn/svnmucc 调用经 env.sh 的 s/sm
# （隔离 --config-dir + --non-interactive）；脚本结束保持矩阵容器运行。
# 容器账号均为测试专用弱口令，不用于任何真实环境。
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/env.sh"

use_cfg repo-write
export OUT_DIR="$WORK_DIR/out/v3"
# PROBE_SECTIONS 控制执行分节（L=本机定位，W=svnmucc 矩阵，P=权限授权，S=汇总）；
# 分节重跑（如只重跑 P）时保留既有 OUT_DIR 产物，只有全量段运行时才清空重建。
PROBE_SECTIONS=${PROBE_SECTIONS:-L,W,P,S}
has_section() { case ",$PROBE_SECTIONS," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }
if has_section L || has_section W; then
  rm -rf "$OUT_DIR"
fi
mkdir -p "$OUT_DIR"
mkdir -p "$WORK_DIR/v3/msg" "$WORK_DIR/v3/wc" "$WORK_DIR/v3-backup"

HTTP_USER=matrixtest
HTTP_PASS=test-pass-123   # 测试专用弱口令（容器内 htpasswd 同步）
RO_USER=rotest
RO_PASS=ro-pass-123       # 测试专用弱口令（P 段临时创建）
CONTAINER=svn114
CONTAINER_FULL=svn-test-matrix-svn114-1
BACKUP_DIR="$WORK_DIR/v3-backup"

# wr <tag> <cmd...>：先把完整 argv 记入 argv.log，再交 run() 执行（out/err/rc 落盘）
wr() {
  local tag=$1; shift
  printf '[%s] %s\n' "$tag" "$*" >> "$OUT_DIR/argv.log"
  run "$tag" "$@"
}
# errcode <tag>：stderr 中错误码（按首次出现顺序去重，逗号连接）
errcode() {
  grep -o 'E[0-9]\{6\}' "$OUT_DIR/$1.err" 2>/dev/null | awk '!seen[$0]++' | paste -sd, -
}
# rc_of <tag>：读取该步退出码
rc_of() { cat "$OUT_DIR/$1.rc" 2>/dev/null; }
# committed_rev <tag>：从成功提交 stdout 提取新修订号（兼容 svnmucc 与 svn commit 两种回执）
committed_rev() {
  sed -n -e 's/^r\([0-9][0-9]*\) committed.*/\1/p' \
         -e 's/^Committed revision \([0-9][0-9]*\)\..*/\1/p' "$OUT_DIR/$1.out" 2>/dev/null | head -1
}
# head_of <url>：带凭据读取仓库当前 HEAD（仅必要时调用；常规推进由提交回执本地累加）
head_of() {
  s --username "$HTTP_USER" --password "$HTTP_PASS" info --xml "$1@" 2>/dev/null \
    | sed -n 's/.*revision="\([0-9][0-9]*\)".*/\1/p' | head -1
}
# receipt <tag> <rev> <target-url> <root-url>：保存提交回执（log -v XML 全文 + 目标 info XML）
receipt() {
  local tag=$1 rev=$2 tgt=$3 root=$4
  wr "$tag-log" s --username "$HTTP_USER" --password "$HTTP_PASS" log --xml -v -r "$rev" "$root@"
  if [ -n "$tgt" ]; then
    wr "$tag-info" s --username "$HTTP_USER" --password "$HTTP_PASS" info --xml "$tgt@"
  fi
}
# cmp_msg <log-xml 文件> <说明原文文件>：从 XML 提取 <msg> 与输入做字节比较
cmp_msg() {
  python3 -I - "$1" "$2" <<'PY'
import sys, xml.etree.ElementTree as ET
xmlf, msgf = sys.argv[1], sys.argv[2]
root = ET.parse(xmlf).getroot()
node = root.find('.//msg')
want = open(msgf, 'rb').read()
got = (node.text or '').encode('utf-8') if node is not None else b''
print('MATCH' if got == want else 'DIFF')
print('want_bytes=%d got_bytes=%d' % (len(want), len(got)))
PY
}
# clean_m6 <服务标识> <仓库根URL> <tag 前缀> <说明文件>：删除 branches/tags 下全部 m6-*
# 节点（正式清理与上一轮残留预清理共用）；每删一个推进全局 HEAD 并保存删除回执。
# 关键前提：svnmucc 不读取 --config-dir 下的 auth 缓存，每次调用必须显式带凭据。
clean_m6() {
  local srv=$1 URL=$2 pfx=$3 msgf=$4
  local BR="$URL/branches" TG="$URL/tags" name loc safe tag2
  wr "list-br-$pfx" s --username "$HTTP_USER" --password "$HTTP_PASS" list --xml "$BR"
  wr "list-tg-$pfx" s --username "$HTTP_USER" --password "$HTTP_PASS" list --xml "$TG"
  {
    sed -n 's/.*<name>\(.*\)<\/name>.*/\1/p' "$OUT_DIR/list-br-$pfx.out" | sed 's|/$||'
    sed -n 's/.*<name>\(.*\)<\/name>.*/\1/p' "$OUT_DIR/list-tg-$pfx.out" | sed 's|/$||'
  } | grep '^m6-' | sort -u > "$OUT_DIR/targets-$pfx.txt"
  W12_COUNT=0
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    loc="$BR/$name"; case "$name" in m6-at*) loc="$TG/$name" ;; esac
    safe=$(printf '%s' "$name" | tr -c 'A-Za-z0-9._-' '_')
    tag2="rm-$pfx-$safe"
    wr "$tag2" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
        --file "$msgf" --revision "$HEAD" -- rm "$loc"
    if [ "$(rc_of "$tag2")" != 0 ]; then
      # 含 @ 的名字兜底：字面 @ 转义为 @@ 后按原目录重试
      loc_esc=$(printf '%s' "$loc" | sed 's/@/@@/g')
      tag2="rm-esc-$pfx-$safe"
      wr "$tag2" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
          --file "$msgf" --revision "$HEAD" -- rm "$loc_esc"
    fi
    if [ "$(rc_of "$tag2")" = 0 ]; then
      HEAD=$(committed_rev "$tag2")
      receipt "$tag2" "$HEAD" "" "$URL"
      W12_COUNT=$((W12_COUNT + 1))
    fi
  done < "$OUT_DIR/targets-$pfx.txt"
}

heads_file="$OUT_DIR/heads.txt"
# 全量运行时重建 HEAD 记录；分节重跑时保留既有记录
if has_section L || has_section W; then
  : > "$heads_file"
fi

# ---------------------------------------------------------------------------
# L 段：本机 svn / svnmucc 定位事实（只读）
# ---------------------------------------------------------------------------
echo "== L local tool layout =="
LDIR="$OUT_DIR/local-layout.txt"
if has_section L; then
{
  echo "## L1 安装目录与符号链接"
  ls -la /opt/homebrew/bin/svn /opt/homebrew/bin/svnmucc /opt/homebrew/bin/svnadmin 2>&1
  echo "realpath(svn)=$(realpath /opt/homebrew/bin/svn)"
  echo "realpath(svnmucc)=$(realpath /opt/homebrew/bin/svnmucc)"
  echo "/opt/homebrew/bin 内 svnmucc 存在: $(ls /opt/homebrew/bin/svnmucc 2>/dev/null || echo NO)"
  echo
  echo "## L2 配置目录只有 svn 链接（同目录无 svnmucc 的触发场景）"
  mkdir -p "$WORK_DIR/v3/svn-only"
  ln -sf /opt/homebrew/bin/svn "$WORK_DIR/v3/svn-only/svn"
  ls -la "$WORK_DIR/v3/svn-only"
  echo "该目录 svnmucc 存在: $(ls "$WORK_DIR/v3/svn-only/svnmucc" 2>/dev/null || echo NO)"
  echo "realpath(配置目录 svn)=$(realpath "$WORK_DIR/v3/svn-only/svn")"
  echo
  echo "## L3 配置目录与真实目录是两个不同目录且两处都无 svnmucc"
  # 复制的 svn 二进制保留只读权限，重跑前先移除旧副本避免 cp 覆盖失败
  mkdir -p "$WORK_DIR/v3/svn-real" "$WORK_DIR/v3/svn-elsewhere"
  rm -f "$WORK_DIR/v3/svn-real/svn"
  cp "$(realpath /opt/homebrew/bin/svn)" "$WORK_DIR/v3/svn-real/svn"
  ln -sf "$WORK_DIR/v3/svn-real/svn" "$WORK_DIR/v3/svn-elsewhere/svn"
  ls -la "$WORK_DIR/v3/svn-elsewhere"
  echo "svn-elsewhere 内 svnmucc 存在: $(ls "$WORK_DIR/v3/svn-elsewhere/svnmucc" 2>/dev/null || echo NO)"
  echo "realpath(svn-elsewhere/svn)=$WORK_DIR/v3/svn-real/svn"
  echo "真实目录 svn-real 内 svnmucc 存在: $(ls "$WORK_DIR/v3/svn-real/svnmucc" 2>/dev/null || echo NO)"
  "$WORK_DIR/v3/svn-elsewhere/svn" --version --quiet
  echo
  echo "## L4 版本与 export peg 支持"
} > "$LDIR" 2>&1
run_raw l4-svn-version "$M6_SVN" --version --quiet
{ echo "svn --version --quiet: $(cat "$OUT_DIR/l4-svn-version.out")"; } >> "$LDIR"
run_raw l4-svnmucc-version "$M6_SVNMUCC" --version
{ echo "svnmucc --version 首行: $(head -1 "$OUT_DIR/l4-svnmucc-version.out")"; } >> "$LDIR"
run_raw l4-svn-help-export "$M6_SVN" help export
grep -n -i 'peg\|@' "$OUT_DIR/l4-svn-help-export.out" > "$OUT_DIR/l4-export-peg.txt" 2>&1
{ echo "svn help export 中 peg/@ 行数: $(wc -l < "$OUT_DIR/l4-export-peg.txt" | tr -d ' ')（见 l4-export-peg.txt）"; } >> "$LDIR"
fi

# ---------------------------------------------------------------------------
# W 段：svnmucc 经 HTTP 全矩阵
# ---------------------------------------------------------------------------
# srv 标识:端口；svn16 为 HTTPv1（SVN 1.6 + Apache 2.2）对照服务端
SRV_LIST="114:9141 110:9101 8:9081 6:9061"

if has_section W; then
for item in $SRV_LIST; do
  srv=${item%%:*}; port=${item##*:}
  URL="http://127.0.0.1:$port/svn/test"
  BR="$URL/branches"
  TG="$URL/tags"
  echo "== W svn$srv ($URL) =="

  # W1 仓库基线：先留一份无凭据读取的错误链（HTTP 401 场景），再带凭据取 revision/UUID
  wr "w1-anon-$srv" s info --xml -- "$URL@"
  wr "w1-$srv" s --username "$HTTP_USER" --password "$HTTP_PASS" info --xml -- "$URL@"
  BASE=$(sed -n 's/.*revision="\([0-9][0-9]*\)".*/\1/p' "$OUT_DIR/w1-$srv.out" | head -1)
  HEAD=$BASE
  echo "svn$srv begin=$BASE" >> "$heads_file"

  msgf="$WORK_DIR/v3/msg/w2-$srv.txt"
  printf 'svnmucc cp probe: create branch on svn%s\n' "$srv" > "$msgf"

  # 预清理：删除上一轮运行残留的 m6-* 节点，保证探针可重复运行；BASE 随之推进
  clean_m6 "$srv" "$URL" "pre-$srv" "$msgf"
  BASE=$HEAD

  cpdst="$BR/m6-probe-$srv"

  # W2 无缓存首次调用（不带凭据）→ 期望认证失败错误链；随后按产品形态在 -- 前注入凭据重试。
  # 注意：svnmucc 与 svn 不同，不读取 --config-dir 下的 auth 缓存，凭据必须逐次显式提供。
  wr "w2-first-$srv" sm --file "$msgf" --revision "$BASE" -- cp 3 "$URL/trunk" "$cpdst"
  wr "w2-retry-$srv" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
      --file "$msgf" --revision "$BASE" -- cp 3 "$URL/trunk" "$cpdst"
  if [ "$(rc_of "w2-retry-$srv")" = 0 ]; then
    HEAD=$(committed_rev "w2-retry-$srv")
  fi
  receipt "w2-$srv" "$HEAD" "$cpdst" "$URL"

  # W3 同名竞争：基线不更新，对同一目标再 cp（该路径 last-changed 已大于基线）
  wr "w3-$srv" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
      --file "$msgf" --revision "$BASE" -- cp 3 "$URL/trunk" "$cpdst"

  # W4a 基线只保护受影响路径：先建无关分支推进 HEAD，再用旧基线删除 probe 分支
  base4a=$HEAD
  wr "w4a-cp-$srv" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
      --file "$msgf" --revision "$base4a" -- cp 3 "$URL/trunk" "$BR/m6-other-$srv"
  if [ "$(rc_of "w4a-cp-$srv")" = 0 ]; then
    HEAD=$(committed_rev "w4a-cp-$srv")
    receipt "w4a-cp-$srv" "$HEAD" "$BR/m6-other-$srv" "$URL"
  fi
  wr "w4a-rm-stale-$srv" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
      --file "$msgf" --revision "$base4a" -- rm "$cpdst"
  if [ "$(rc_of "w4a-rm-stale-$srv")" = 0 ]; then
    HEAD=$(committed_rev "w4a-rm-stale-$srv")
    receipt "w4a-rm-$srv" "$HEAD" "" "$URL"
  fi

  # W4b 受影响路径已变：重建 probe2 分支后在其子树内提交修改，再用旧基线删除
  base4b=$HEAD
  wr "w4b-cp-$srv" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
      --file "$msgf" --revision "$base4b" -- cp 3 "$URL/trunk" "$BR/m6-probe2-$srv"
  if [ "$(rc_of "w4b-cp-$srv")" = 0 ]; then
    HEAD=$(committed_rev "w4b-cp-$srv")
    receipt "w4b-cp-$srv" "$HEAD" "$BR/m6-probe2-$srv" "$URL"
  fi
  wcdir="$WORK_DIR/v3/wc/$srv"
  rm -rf "$wcdir"
  wr "w4b-co-$srv" s --username "$HTTP_USER" --password "$HTTP_PASS" \
      checkout "$BR/m6-probe2-$srv" "$wcdir"
  printf 'modified by m6 probe\n' >> "$wcdir/src/hello.txt"
  wr "w4b-commit-$srv" s --username "$HTTP_USER" --password "$HTTP_PASS" \
      commit --file "$msgf" "$wcdir"
  if [ "$(rc_of "w4b-commit-$srv")" = 0 ]; then
    HEAD=$(committed_rev "w4b-commit-$srv")
  fi
  wr "w4b-rm-stale-$srv" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
      --file "$msgf" --revision "$base4b" -- rm "$BR/m6-probe2-$srv"

  # W5 来源 / 目标不存在
  now=$HEAD
  wr "w5-cp-nosrc-$srv" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
      --file "$msgf" --revision "$now" -- cp 3 "$URL/trunk-nonexist" "$BR/m6-nope-$srv"
  wr "w5-rm-notgt-$srv" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
      --file "$msgf" --revision "$now" -- rm "$BR/m6-notthere-$srv"

  # W6 多动作同一事务：cp 合法 + rm 指向不存在路径，任一失败整事务作废
  wr "w6-multi-$srv" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
      --file "$msgf" --revision "$now" -- \
      cp 3 "$URL/trunk" "$BR/m6-multi-$srv" rm "$BR/m6-ghost-$srv"
  wr "w6-headcheck-$srv" s --username "$HTTP_USER" --password "$HTTP_PASS" info --xml -- "$URL@"
  head_after_w6=$(sed -n 's/.*revision="\([0-9][0-9]*\)".*/\1/p' "$OUT_DIR/w6-headcheck-$srv.out" | head -1)
  if [ "$head_after_w6" = "$now" ]; then
    echo "svn$srv w6: HEAD unchanged at $now (transaction atomic)" >> "$heads_file"
  else
    echo "svn$srv w6: HEAD moved $now -> $head_after_w6 (NOT atomic!)" >> "$heads_file"
    HEAD=$head_after_w6
  fi

  # W7 --revision HEAD（非数字基线）→ 期望参数错误
  wr "w7-headrev-$srv" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
      --file "$msgf" --revision HEAD -- cp 3 "$URL/trunk" "$BR/m6-head-$srv"

  # W8/W9/W2b 仅在 svn114 做一遍（客户端行为，不随服务端变化）
  if [ "$srv" = 114 ]; then
    # W2b 凭据注入位置对照：产品形态（-- 之前）为基准，另测 -- 之后两种位置
    wr "w2b-a-114" sm --username "$HTTP_USER" --password "$HTTP_PASS" --file "$msgf" \
        --revision "$HEAD" -- cp 3 "$URL/trunk" "$BR/m6-pos-a-114"
    [ "$(rc_of "w2b-a-114")" = 0 ] && HEAD=$(committed_rev "w2b-a-114")
    wr "w2b-b-114" sm --file "$msgf" --revision "$HEAD" -- \
        cp 3 "$URL/trunk" "$BR/m6-pos-b-114" --username "$HTTP_USER" --password "$HTTP_PASS"
    wr "w2b-c-114" sm --file "$msgf" --revision "$HEAD" -- \
        cp 3 "$URL/trunk" "$BR/m6-pos-c-114" put "$msgf" "$BR/m6-pos-c-114/x.txt" \
        --username "$HTTP_USER" --password "$HTTP_PASS"

    # W8 目标 URL 含 @：先按字面传，若 svnmucc 把尾部 @HEAD 解析为 peg 再试 @@ 转义
    wr "w8-cp-114" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
        --file "$msgf" --revision "$HEAD" -- cp 3 "$URL/trunk" "$TG/m6-at@HEAD"
    if [ "$(rc_of "w8-cp-114")" != 0 ]; then
      wr "w8-cp-esc-114" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
          --file "$msgf" --revision "$HEAD" -- cp 3 "$URL/trunk" "$TG/m6-at@@HEAD"
    fi
    wr "w8-list-114" s --username "$HTTP_USER" --password "$HTTP_PASS" list --xml "$TG"

    # W9 说明文件：空文件 / 多行（中文、空行、首尾空格、Emoji+单引号、-- 开头行）/ 缺省
    zerof="$WORK_DIR/v3/msg/zero.txt"; : > "$zerof"
    wr "w9a-114" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
        --file "$zerof" --revision "$HEAD" -- mkdir "$BR/m6-msg-a"
    [ "$(rc_of "w9a-114")" = 0 ] && HEAD=$(committed_rev "w9a-114")
    wr "w9a-log-114" s --username "$HTTP_USER" --password "$HTTP_PASS" log --xml -v -r "$HEAD" "$URL@"
    cmp_msg "$OUT_DIR/w9a-log-114.out" "$zerof" > "$OUT_DIR/w9a-cmp.txt" 2>&1

    multif="$WORK_DIR/v3/msg/multi.txt"
    printf '首行中文说明\n\n行中含单引号 %s 与 Emoji 🎉 的行\n  首尾都有空格的行  \n-- 以双连字符开头的行\n' \
      "'" > "$multif"
    wr "w9b-114" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
        --file "$multif" --revision "$HEAD" -- mkdir "$BR/m6-msg-b"
    [ "$(rc_of "w9b-114")" = 0 ] && HEAD=$(committed_rev "w9b-114")
    wr "w9b-log-114" s --username "$HTTP_USER" --password "$HTTP_PASS" log --xml -v -r "$HEAD" "$URL@"
    cmp_msg "$OUT_DIR/w9b-log-114.out" "$multif" > "$OUT_DIR/w9b-cmp.txt" 2>&1

    wr "w9c-nomsg-114" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
        --revision "$HEAD" -- mkdir "$BR/m6-msg-c"
    if [ "$(rc_of "w9c-nomsg-114")" = 0 ]; then
      HEAD=$(committed_rev "w9c-nomsg-114")
      wr "w9c-log-114" s --username "$HTTP_USER" --password "$HTTP_PASS" log --xml -v -r "$HEAD" "$URL@"
    fi
    run_raw w9-help "$M6_SVNMUCC" --help
    grep -n -i 'encoding' "$OUT_DIR/w9-help.out" > "$OUT_DIR/w9-encoding.txt" 2>&1 || true
  fi

  # W12 正式清理：删除本次创建的全部 m6-* 节点（每删一个推进基线，保存删除回执）
  clean_m6 "$srv" "$URL" "w12-$srv" "$msgf"
  echo "svn$srv w12 removed=$W12_COUNT" >> "$heads_file"

  # W13 svn:// 对照（仅 svn114 做一次）：无凭据 cp，svnserve anon-access=none
  if [ "$srv" = 114 ]; then
    use_cfg svnproto
    wr "w13-svnproto" sm --file "$msgf" --revision "$HEAD" -- \
        cp 3 svn://127.0.0.1:3694/test/trunk svn://127.0.0.1:3694/test/branches/m6-svnproto
    use_cfg repo-write
  fi

  echo "svn$srv afterW=$HEAD" >> "$heads_file"
done
fi

# ---------------------------------------------------------------------------
# P 段：路径授权与日志授权（仅 svn114；容器内临时配置，先备份后修改）
# ---------------------------------------------------------------------------
if has_section P; then
echo "== P authz on svn114 =="
URL="http://127.0.0.1:9141/svn/test"

# 分节重跑 P 时清掉 heads.txt 里上一轮的 final 行，避免重复
if has_section L || has_section W; then :; else
  sed -i '' -e '/final/d' "$heads_file" 2>/dev/null || sed -i -e '/final/d' "$heads_file"
fi
URL="http://127.0.0.1:9141/svn/test"

# P0 侦察：Apache 布局、模块、htpasswd、pid 文件、入口脚本重置语义
docker exec "$CONTAINER_FULL" sh -c '
  echo "## apache 二进制"; ls /usr/sbin | grep -E "^httpd|^apache"
  echo "## pid 文件"; cat /run/apache2/httpd.pid 2>/dev/null
  echo "## dav/authz 模块"; grep -n "LoadModule.*dav_svn\|LoadModule.*authz_svn" /etc/apache2/httpd.conf
  echo "## dav 片段 include 位置"; grep -n "svn-matrix" /etc/apache2/httpd.conf
  echo "## dav 片段内容"; cat /etc/svn-matrix/dav_svn_24.conf
  echo "## htpasswd 工具与现有条目"; ls -la /usr/bin/htpasswd; cat /etc/svn-matrix/http.users
  echo "## 入口脚本仓库初始化幂等性"; grep -n "format\|exit 0" /etc/svn-matrix/init-repo.sh
  echo "## 容器内 svn/svnadmin 版本"; svn --version --quiet
' > "$OUT_DIR/p0-recon.txt" 2>&1
echo "P0 recon saved" >&2

# P1 建目录：private/ 与 open/ 各含一个文件（一次 svnmucc 事务，显式凭据）。
# 幂等：分节重跑时目录可能已存在，先探测，存在则只刷新基线。
wr "p1-check" s --username "$HTTP_USER" --password "$HTTP_PASS" list --xml "$URL"
if grep -q '<name>private</name>' "$OUT_DIR/p1-check.out"; then
  echo "p1: private/open already exist, skip creation" > "$OUT_DIR/p1-skip.txt"
  now=$(head_of "$URL")
else
  now=$(head_of "$URL")
  printf 'guard file for private\n' > "$WORK_DIR/v3/msg/p1-private.txt"
  printf 'note file for open\n' > "$WORK_DIR/v3/msg/p1-open.txt"
  printf 'create private/open trees for authz probe\n' > "$WORK_DIR/v3/msg/p1.txt"
  wr "p1-mkdir" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
      --file "$WORK_DIR/v3/msg/p1.txt" --revision "$now" -- \
      mkdir "$URL/private" put "$WORK_DIR/v3/msg/p1-private.txt" "$URL/private/guard.txt" \
      mkdir "$URL/open" put "$WORK_DIR/v3/msg/p1-open.txt" "$URL/open/note.txt"
  now=$(committed_rev "p1-mkdir")
  [ -z "$now" ] && now=$(head_of "$URL")
fi

# P2 临时配置：/etc/svn-matrix 与 /seed 是 compose 的 :ro 挂载，不可写；
# 实际生效的 DAV 片段是镜像内的 /etc/apache2/conf.d/dav_svn.conf（容器可写层）。
# 步骤：备份 → htpasswd 复制到可写路径并追加只读账号 → 写 authz → 改 dav_svn.conf → graceful。
# docker cp 不支持容器到容器直拷，经本机中转；htpasswd 失败则不改 Apache 配置（避免坏配置）。
docker cp "$CONTAINER_FULL:/etc/apache2/conf.d/dav_svn.conf" "$BACKUP_DIR/dav_svn.conf"
docker cp "$CONTAINER_FULL:/etc/svn-matrix/http.users" "$BACKUP_DIR/http.users.orig"
echo "backed up: dav_svn.conf 与原始 http.users（只读挂载内未改）" > "$BACKUP_DIR/README.txt"
docker cp "$CONTAINER_FULL:/etc/svn-matrix/http.users" "$WORK_DIR/v3/http.users.stage"
docker cp "$WORK_DIR/v3/http.users.stage" "$CONTAINER_FULL:/srv/svn/http.users"
docker exec "$CONTAINER_FULL" htpasswd -b /srv/svn/http.users "$RO_USER" "$RO_PASS" \
  > "$OUT_DIR/p2-htpasswd.txt" 2>&1
if [ $? -eq 0 ]; then
  {
    printf '# 路径授权：matrixtest 读写全部；rotest 只读根，private 对 rotest 无权限\n'
    printf '[test:/]\nmatrixtest = rw\nrotest = r\n'
    printf '[test:/private]\nrotest =\n'
  } > "$WORK_DIR/v3/authz"
  docker cp "$WORK_DIR/v3/authz" "$CONTAINER_FULL:/srv/svn/authz"
  docker exec "$CONTAINER_FULL" chmod 644 /srv/svn/authz /srv/svn/http.users
  docker exec "$CONTAINER_FULL" sed -i \
    -e 's|/etc/svn-matrix/http.users|/srv/svn/http.users|' \
    -e '/SVNParentPath/a AuthzSVNAccessFile /srv/svn/authz' \
    /etc/apache2/conf.d/dav_svn.conf
  docker exec "$CONTAINER_FULL" cat /etc/apache2/conf.d/dav_svn.conf > "$OUT_DIR/p2-dav-after.txt" 2>&1
  docker exec "$CONTAINER_FULL" /usr/sbin/httpd -k graceful > "$OUT_DIR/p2-graceful.txt" 2>&1 \
    || docker exec "$CONTAINER_FULL" sh -c 'kill -USR1 "$(cat /run/apache2/httpd.pid)"' \
       >> "$OUT_DIR/p2-graceful.txt" 2>&1
else
  echo "P2 aborted: htpasswd failed, Apache config left untouched" >> "$OUT_DIR/p2-htpasswd.txt"
fi
printf 'http_code=' > "$OUT_DIR/p2-curl.txt"
curl -s -o /dev/null --max-time 10 -w '%{http_code}\n' \
  -u "$HTTP_USER:$HTTP_PASS" "$URL/" >> "$OUT_DIR/p2-curl.txt" 2>&1

# P3 只读账号写：cp 与 rm 各一次，记录完整错误链（权限拒绝 vs 需要补录凭据的区分依据）
printf 'readonly account write probe\n' > "$WORK_DIR/v3/msg/p3.txt"
use_cfg rocred
wr "p3-ro-cp" sm --username "$RO_USER" --password "$RO_PASS" --file "$WORK_DIR/v3/msg/p3.txt" \
    --revision "$now" -- cp 3 "$URL/trunk" "$URL/branches/m6-ro"
wr "p3-ro-rm" sm --username "$RO_USER" --password "$RO_PASS" --file "$WORK_DIR/v3/msg/p3.txt" \
    --revision "$now" -- rm "$URL/branches/m6-other-114"

# P4 只读账号读：根 / trunk / open 应成功，private 应失败
wr "p4-ro-root" s --username "$RO_USER" --password "$RO_PASS" info --xml -- "$URL@"
wr "p4-ro-trunk" s --username "$RO_USER" --password "$RO_PASS" info --xml -- "$URL/trunk@"
wr "p4-ro-open" s --username "$RO_USER" --password "$RO_PASS" info --xml -- "$URL/open@"
wr "p4-ro-private" s --username "$RO_USER" --password "$RO_PASS" info --xml -- "$URL/private@"

# P5 日志授权：matrixtest 在 private 提交得到修订 N，rotest 与 matrixtest 各自对照取日志
printf 'second private write for log probe\n' > "$WORK_DIR/v3/msg/p5.txt"
wr "p5-mt-put" sm --username "$HTTP_USER" --password "$HTTP_PASS" \
    --file "$WORK_DIR/v3/msg/p5.txt" --revision "$now" -- \
    put "$WORK_DIR/v3/msg/p1-private.txt" "$URL/private/guard2.txt"
N=$(committed_rev "p5-mt-put")
wr "p5-ro-log-private" s --username "$RO_USER" --password "$RO_PASS" log --xml -v -r "$N" "$URL/private@"
wr "p5-ro-log-root" s --username "$RO_USER" --password "$RO_PASS" log --xml -v -r "$N" "$URL@"
grep -c 'private' "$OUT_DIR/p5-ro-log-root.out" > "$OUT_DIR/p5-ro-log-root-private-hits.txt" 2>&1 || true
wr "p5-mt-log-private" s --username "$HTTP_USER" --password "$HTTP_PASS" log --xml -v -r "$N" "$URL/private@"
wr "p5-mt-log-root" s --username "$HTTP_USER" --password "$HTTP_PASS" log --xml -v -r "$N" "$URL@"
grep -c 'private' "$OUT_DIR/p5-mt-log-root.out" > "$OUT_DIR/p5-mt-log-root-private-hits.txt" 2>&1 || true

# P6 无缓存匿名访问受保护路径：Require valid-user 下 private 与 open 都应被拒
use_cfg anon
wr "p6-anon-private" s --no-auth-cache info --xml -- "$URL/private@"
wr "p6-anon-open" s --no-auth-cache info --xml -- "$URL/open@"
use_cfg repo-write

# P7 恢复准备只写入 SUMMARY（不执行 force-recreate）
echo "svn114 final(after P)=$(head_of "$URL")" >> "$heads_file"

# 其余服务端最终 HEAD
for item in $SRV_LIST; do
  srv=${item%%:*}; port=${item##*:}
  echo "svn$srv final=$(head_of "http://127.0.0.1:$port/svn/test")" >> "$heads_file"
done
fi

# ---------------------------------------------------------------------------
# SUMMARY.md：结果矩阵、HTTPv1 差异、权限错误链、定位事实、容器修改清单
# ---------------------------------------------------------------------------
matrix_cases="w1-anon w2-first w2-retry w3 w4a-cp w4a-rm-stale w4b-cp w4b-commit w4b-rm-stale w5-cp-nosrc w5-rm-notgt w6-multi w7-headrev"
if has_section S; then
SUM="$OUT_DIR/SUMMARY.md"
SUM="$OUT_DIR/SUMMARY.md"
{
  echo "# M6 阶段 0 仓库写入探针（v3）汇总"
  echo
  echo "生成时间：$(date '+%Y-%m-%d %H:%M:%S')"
  echo
  echo "## 1. 各服务端 HEAD"
  echo
  echo '```'
  cat "$heads_file"
  echo '```'
  echo
  echo "## 2. 结果矩阵（rc + 错误码；rc=0 为成功，成功行另见对应 .out 回执）"
  echo
  echo "| 用例 | svn114(9141) | svn110(9101) | svn18(9081) | svn16(9061) |"
  echo "|------|--------------|--------------|-------------|-------------|"
  for c in $matrix_cases; do
    printf '| %s |' "$c"
    for item in $SRV_LIST; do
      srv=${item%%:*}
      tag="$c-$srv"
      if [ -f "$OUT_DIR/$tag.rc" ]; then
        printf ' rc=%s %s |' "$(rc_of "$tag")" "$(errcode "$tag")"
      else
        printf ' - |'
      fi
    done
    echo
  done
  # W12 正式清理汇总行（不含预清理）
  printf '| w12-rm(逐个) |'
  for item in $SRV_LIST; do
    srv=${item%%:*}
    list=$(ls "$OUT_DIR" | grep "^rm-w12-$srv-.*\.rc$" | grep -v -- '-log\.rc\|-info\.rc' | while read -r f; do cat "$OUT_DIR/$f"; done | paste -sd, -)
    printf ' %s |' "${list:-none}"
  done
  echo
  # svn114 专属用例（W2b/W8/W9）
  echo
  echo "### svn114 专属用例（W2b 选项位置 / W8 含 @ / W9 说明文件）"
  echo
  echo "| 用例 | rc | 错误码 / 结果 |"
  echo "|------|----|----------------|"
  for c in w2b-a-114 w2b-b-114 w2b-c-114 w8-cp-114 w8-cp-esc-114 w9a-114 w9b-114 w9c-nomsg-114; do
    [ -f "$OUT_DIR/$c.rc" ] && printf '| %s | %s | %s |\n' "$c" "$(rc_of "$c")" "$(errcode "$c")"
  done
  echo
  echo "W9 字节比较："
  echo '```'
  cat "$OUT_DIR/w9a-cmp.txt" 2>/dev/null
  cat "$OUT_DIR/w9b-cmp.txt" 2>/dev/null
  echo '```'
  echo
  echo "svnmucc --help 中的 encoding："
  echo '```'
  cat "$OUT_DIR/w9-encoding.txt" 2>/dev/null || echo "(无 encoding 项)"
  echo '```'
  echo
  echo "W8 tags 列表（核对节点名是否字面含 @）："
  echo '```'
  grep '<name>' "$OUT_DIR/w8-list-114.out" 2>/dev/null
  echo '```'
  echo
  echo "## 3. HTTPv1（svn16）与 svn114 逐用例差异"
  echo
  echo "| 用例 | svn114 (rc/错误码) | svn16 (rc/错误码) | 一致 |"
  echo "|------|--------------------|-------------------|------|"
  for c in $matrix_cases; do
    a="rc=$(rc_of "$c-114") $(errcode "$c-114")"
    b="rc=$(rc_of "$c-6") $(errcode "$c-6")"
    [ "$a" = "$b" ] && verdict="是" || verdict="**否**"
    printf '| %s | %s | %s | %s |\n' "$c" "$a" "$b" "$verdict"
  done
  echo
  echo "W13 svn:// 无凭据对照（svn114）："
  echo '```'
  echo "rc=$(rc_of w13-svnproto 2>/dev/null)"; cat "$OUT_DIR/w13-svnproto.err" 2>/dev/null
  echo '```'
  echo
  echo "## 4. 权限与日志授权错误链全文（svn114）"
  echo
  echo "### P3 只读账号写（cp / rm）"
  echo '```'
  echo "--- p3-ro-cp.err"; cat "$OUT_DIR/p3-ro-cp.err" 2>/dev/null
  echo "--- p3-ro-rm.err"; cat "$OUT_DIR/p3-ro-rm.err" 2>/dev/null
  echo '```'
  echo
  echo "### P4 只读账号读（root/trunk/open 成功，private 失败）"
  echo '```'
  for t in p4-ro-root p4-ro-trunk p4-ro-open p4-ro-private; do
    echo "--- $t rc=$(rc_of "$t")"; tail -3 "$OUT_DIR/$t.err" 2>/dev/null
  done
  echo '```'
  echo
  echo "### P5 日志授权（rotest 对 private 与根）"
  echo '```'
  echo "--- p5-ro-log-private rc=$(rc_of p5-ro-log-private)"; cat "$OUT_DIR/p5-ro-log-private.err" 2>/dev/null
  echo "--- p5-ro-log-root rc=$(rc_of p5-ro-log-root)"
  echo "root 日志中 private 出现次数: $(cat "$OUT_DIR/p5-ro-log-root-private-hits.txt" 2>/dev/null)"
  echo "--- p5-mt-log-root rc=$(rc_of p5-mt-log-root)"
  echo "matrixtest root 日志中 private 出现次数: $(cat "$OUT_DIR/p5-mt-log-root-private-hits.txt" 2>/dev/null)"
  echo '```'
  echo
  echo "### P6 无缓存匿名访问"
  echo '```'
  for t in p6-anon-private p6-anon-open; do
    echo "--- $t rc=$(rc_of "$t")"; cat "$OUT_DIR/$t.err" 2>/dev/null
  done
  echo '```'
  echo
  echo "P2 探活 curl http_code: $(cat "$OUT_DIR/p2-curl.txt" 2>/dev/null)"
  echo
  echo "## 5. 本机工具定位事实"
  echo
  echo '```'
  cat "$LDIR" 2>/dev/null
  echo '```'
  echo
  echo "## 6. 对 svn114 容器的临时修改与恢复方法"
  echo
  echo "修改清单（备份在 $BACKUP_DIR/：dav_svn.conf 为改前原样、http.users.orig 为只读挂载内的原始文件）："
  echo
  echo "1. /etc/apache2/conf.d/dav_svn.conf（容器可写层，镜像内原文件已备份）："
  echo "   AuthUserFile 改指 /srv/svn/http.users；SVNParentPath 行后加 AuthzSVNAccessFile /srv/svn/authz"
  echo "2. /srv/svn/http.users：新增文件（原 http.users 内容 + rotest 行；原文件在 :ro 挂载内未动）"
  echo "3. /srv/svn/authz：新增文件（路径授权表）"
  echo "4. 仓库新增目录 /private /open（P1）与 private/guard2.txt（P5），随数据留存"
  echo
  echo "恢复方法（任选其一，本次均未执行）："
  echo
  echo "- 精确还原配置并 graceful："
  echo '```'
  echo "  docker cp $BACKUP_DIR/dav_svn.conf $CONTAINER_FULL:/etc/apache2/conf.d/dav_svn.conf"
  echo "  docker exec $CONTAINER_FULL rm -f /srv/svn/authz /srv/svn/http.users"
  echo "  docker exec $CONTAINER_FULL /usr/sbin/httpd -k graceful"
  echo '```'
  echo "- 仓库写入数据（/private /open）如需彻底回到 seed r3："
  echo '```'
  echo '  docker compose -f "${SVN_MATRIX_COMPOSE_FILE:?请设置为 SVN 测试矩阵的 Compose 文件路径}" up -d --force-recreate svn114'
  echo '```'
  echo "  （容器重建后 init-repo.sh 重新 load seed；其余三个容器未做任何容器内修改，无需恢复。）"
  echo
  echo "## 7. 人工复核提示"
  echo
  echo "- W2 / P3 完整错误链原文：w2-first-*.err、p3-ro-cp.err（权限区分依据）"
  echo "- W4b：w4b-rm-stale-*.err（期望 E160028）"
  echo "- W10 回执：w2-*-log.out、w12-rm-*-log.out（copyfrom / action=delete）"
  echo "- W9 字节比较：w9a-cmp.txt、w9b-cmp.txt"
} > "$SUM"
fi

echo "== done =="
echo "SUMMARY: $SUM"
cat "$heads_file"
