#!/bin/zsh
set -eu
project_dir="${0:A:h}"
# Finder launches Terminal with a different PATH from many interactive shells.
candidates=("${commands[node]:-}" /opt/homebrew/opt/node@24/bin/node
  /usr/local/opt/node@24/bin/node /opt/homebrew/bin/node /usr/local/bin/node
  "$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node"
  "$HOME"/.nvm/versions/node/v24.*/bin/node(N))
for runtime in "${candidates[@]}"; do
  [[ -x "$runtime" && -f "$runtime" ]] || continue
  if "$runtime" -e 'process.exit(Number(process.versions.node.split(".")[0]) === 24 ? 0 : 1)' 2>/dev/null; then
    if (( $# )); then
      if [[ $# -eq 3 && "$1" == --preview ]]; then
        exec "$runtime" "$project_dir/src/docx-record-compiler.mjs" "$2" --out "$3"
      fi
      print -u2 '用法：Start-InELN.command [--preview 输入.docx 输出目录]'
      exit 2
    fi
    print '鹰谷工作台使用本机浏览器。使用期间请保持终端打开，完成后按 Control-C 退出。'
    exec "$runtime" "$project_dir/src/local-gui-server.mjs" --open
  fi
done
print -u2 '需要 Node.js 24。请安装适合本机的 Node.js 24，或用 Homebrew 执行 brew install node@24 后重新打开。'
exit 1
