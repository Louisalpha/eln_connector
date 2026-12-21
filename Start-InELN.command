#!/bin/zsh
set -eu
umask 077
project_dir="${0:A:h}"
mode=desktop
if (( $# )); then
  if [[ $# -eq 3 && "$1" == --preview ]]; then
    mode=preview
  elif [[ $# -ne 1 || "$1" != --self-check ]]; then
    print -u2 '用法 Start-InELN.command [--preview 输入.docx 输出目录 | --self-check]'
    exit 2
  fi
fi

# Finder launches Terminal with a different PATH from many interactive shells.
candidates=("${commands[node]:-}" /opt/homebrew/opt/node@24/bin/node
  /usr/local/opt/node@24/bin/node /opt/homebrew/bin/node /usr/local/bin/node
  "$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node"
  "$HOME"/.nvm/versions/node/v24.*/bin/node(N))
unset -m 'NODE_*' 'OPENSSL_*' 'DYLD_*' || true
unset SSLKEYLOGFILE VSCODE_INSPECTOR_OPTIONS || true
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
for runtime in "${candidates[@]}"; do
  [[ "$runtime" == /* && -x "$runtime" && -f "$runtime" ]] || continue
  if "$runtime" --input-type=module -e '
    const supported = process.versions.node.split(".")[0] === "24" &&
      (process.argv[1] === "preview" || typeof import.meta.main === "boolean");
    process.exit(supported ? 0 : 1);
  ' "$mode" 2>/dev/null; then
    if [[ "$mode" == preview ]]; then
      # Keep relative input and output paths relative to the caller.
      exec "$runtime" "$project_dir/src/docx-record-compiler.mjs" "$2" --out "$3"
    fi
    # The desktop entry resolves this user's workspace and manages shutdown.
    exec "$runtime" --disable-warning=ExperimentalWarning "$project_dir/src/desktop.mjs" "$@"
  fi
done
print -u2 '轻量版需要较新的 Node.js 24。请更新到 24.x 的最新补丁版本，或使用自带运行环境的“鹰谷记录.app”。'
exit 1
