#!/bin/zsh -f
# WorkBuddy launches this entry over stdio. Keep stdout exclusively for MCP.
set -eu
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset -m 'NODE_*' 'OPENSSL_*' 'DYLD_*' || true
unset SSLKEYLOGFILE VSCODE_INSPECTOR_OPTIONS
dir="${0:A:h}"
case "$(/usr/bin/uname -m)" in
  arm64) cpu=arm64 ;;
  x86_64)
    cpu=x64
    if [[ "$(/usr/sbin/sysctl -n sysctl.proc_translated 2>/dev/null || true)" == 1 ]]; then
      cpu=arm64
    fi ;;
  *) print -u2 '需要 Apple 芯片或 Intel Mac。'; exit 1 ;;
esac
exec "$dir/$cpu/node" "$@"
