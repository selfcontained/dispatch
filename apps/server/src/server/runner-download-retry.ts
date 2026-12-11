/** Also embedded between the marker lines in the standalone Linux installer. */
export const RUNNER_DOWNLOAD_RETRY_SH = `# BEGIN RUNNER DOWNLOAD RETRY
dispatch_fetch() {
  _df_deadline=$(($(date +%s) + 120))
  _df_attempt=0
  while :; do
    _df_remaining=$((_df_deadline - $(date +%s)))
    [ "$_df_remaining" -gt 0 ] || break
    _df_attempt=$((_df_attempt + 1))
    http=$(dispatch_curl "$1" "$2" "$3" "$_df_remaining") || return
    case "$http" in 2??) return 0 ;; esac
    [ "$http" = 503 ] || return 22
    _df_code=$(sed -n 's/.*"code"[[:space:]]*:[[:space:]]*"\\([a-z_]*\\)".*/\\1/p' "$2")
    [ "$_df_code" = runner_preparing ] || return 22
    if [ "\${DISPATCH_RUNNER_PREPARING_ANNOUNCED:-0}" != 1 ]; then
      echo 'Dispatch is preparing the runner download…' >&2
      export DISPATCH_RUNNER_PREPARING_ANNOUNCED=1
    fi
    _df_delay=$(sed -n 's/^[Rr][Ee][Tt][Rr][Yy]-[Aa][Ff][Tt][Ee][Rr]:[[:space:]]*\\([0-9][0-9]*\\)[[:space:]\\r]*$/\\1/p' "$3" | tail -n 1)
    case "$_df_delay" in ''|*[!0-9]*|?????????*) break ;; esac
    # Strip leading zeroes before shell arithmetic (which may interpret octal).
    _df_delay=$(printf '%s' "$_df_delay" | sed 's/^0*//'); _df_delay=\${_df_delay:-0}
    _df_remaining=$((_df_deadline - $(date +%s)))
    [ "$_df_attempt" -lt 12 ] && [ "$_df_delay" -lt "$_df_remaining" ] || break
    sleep "$_df_delay"
  done
  _df_reason=$(sed -n 's/^{"error":"\\([^"\\\\]*\\)".*$/\\1/p' "$2")
  dispatch_preparation_failed "\${_df_reason:-Dispatch is still preparing the runner download. Try again in a minute.}"
  return 22
}
# END RUNNER DOWNLOAD RETRY`;
