#!/usr/bin/env bash
set -eu

keep_state=false
if [[ $# == 1 && $1 == --keep-state ]]; then
  keep_state=true
elif [[ $# != 0 ]]; then
  echo '用法：uninstall.sh [--keep-state]' >&2
  exit 2
fi

refuse() {
  echo "拒绝卸载：目标路径不安全（${target}）。" >&2
  exit 1
}

: "${HOME:?无法确定用户主目录}"
target=${AGY_PLUGIN_DIR-"$HOME/.gemini/config/plugins/astra-architect"}
while [[ $target == */ && $target != / ]]; do target=${target%/}; done
[[ -n $target && ! -L $target ]] || refuse
if [[ ! -e $target ]]; then
  echo '未安装 Codex 工作台。'
  exit 0
fi

target=$(CDPATH= cd -P -- "$target" && pwd -P) || refuse
[[ -n $target && ! $target -ef / && ! $target -ef $HOME ]] || refuse
[[ ${target##*/} == astra-architect || -f $target/plugin.json ]] || refuse

if $keep_state; then
  for name in plugin.json README.md LICENSE assets rules scripts sidecars skills tests; do
    rm -rf -- "$target/$name"
  done
  echo '已卸载 Codex 工作台，保留 state/。'
else
  rm -rf -- "$target"
  echo '已卸载 Codex 工作台。'
fi
