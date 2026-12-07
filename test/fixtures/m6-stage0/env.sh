#!/bin/bash
# 运行时核验共享环境：本机 svn / svnmucc 与隔离的客户端配置目录。
# 用法：source env.sh 后调用 s() / sm() / run()。脚本内一律经这两个函数调用
# svn 与 svnmucc，不直接写裸命令，保证每次调用都带隔离的 --config-dir。
# 禁止读写全局 ~/.subversion：命令行的 --username 在本地仓库下也会写入其用户名缓存。
set -u
export WORK_DIR=${WORK_DIR:-/tmp/svn-anywhere-m6-stage0}
export M6_SVN=${M6_SVN:-$(command -v svn)}
export M6_SVNMUCC=${M6_SVNMUCC:-$(command -v svnmucc)}
export M6_SVNADMIN=${M6_SVNADMIN:-$(command -v svnadmin)}
# 每个探针用独立的配置目录：export CFG_DIR="$WORK_DIR/config-dir-<探针名>"; use_cfg
export CFG_DIR=${CFG_DIR:-$WORK_DIR/config-dir}
use_cfg() { export CFG_DIR="$WORK_DIR/config-dir-$1"; mkdir -p "$CFG_DIR"; }
# 产品与测试固定 en_US.UTF-8，避免输出与错误文本本地化；需要对比 locale 的步骤
# 在单条命令前用 env LC_ALL=... LANG=... 临时覆盖。
export LANG=en_US.UTF-8
export LC_ALL=en_US.UTF-8

# s <svn 参数...>：隔离配置目录的 svn。一律带 --no-auth-cache：本机 svn 只支持
# macOS Keychain 一种凭据缓存后端，带 --username/--password 的调用若不禁止缓存，
# 测试弱口令会被写进系统 Keychain。
s() { "$M6_SVN" --config-dir "$CFG_DIR" --non-interactive --no-auth-cache "$@"; }
# sm <svnmucc 参数...>：隔离配置目录的 svnmucc，同样禁止凭据缓存
sm() { "$M6_SVNMUCC" --config-dir "$CFG_DIR" --non-interactive --no-auth-cache "$@"; }
# admin <svnadmin 参数...>
admin() { "$M6_SVNADMIN" "$@"; }

# run <tag> <cmd...>：stdout / stderr / 退出码分别存到 $OUT_DIR/<tag>.{out,err,rc}
# 并打印一行 [tag] rc=N。调用方先 export OUT_DIR。
run() {
  local tag=$1; shift
  mkdir -p "$OUT_DIR"
  "$@" >"$OUT_DIR/$tag.out" 2>"$OUT_DIR/$tag.err"; local rc=$?
  echo "$rc" > "$OUT_DIR/$tag.rc"
  printf '[%s] rc=%s\n' "$tag" "$rc"
}
# 不经 s() 的原样命令（对比 locale 或验证未隔离行为时使用）
run_raw() {
  local tag=$1; shift
  mkdir -p "$OUT_DIR"
  "$@" >"$OUT_DIR/$tag.out" 2>"$OUT_DIR/$tag.err"; local rc=$?
  echo "$rc" > "$OUT_DIR/$tag.rc"
  printf '[%s] rc=%s\n' "$tag" "$rc"
}
# both <tag>：依次打印该步的 out / err 原文
both() { echo "--- $1.out"; cat "$OUT_DIR/$1.out"; echo "--- $1.err"; cat "$OUT_DIR/$1.err"; }
