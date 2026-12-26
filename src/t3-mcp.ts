/** Accept the target CLI's {url, connect} or older {url} response, never a Connect tunnel or upstream. */
export const mcpEndpointScript = `_ichor_mcp_url() {
  local mcp_out ws field direct pattern endpoint
  mcp_out=$("$T3" mcp url --json </dev/null) || return 1
  ws='[[:space:]]*'
  field='"url"'$ws':'$ws'"([^"[:space:]]+)"'
  direct='"connect"'$ws':'$ws'false'
  pattern="^$ws[{]$ws$field$ws(,$ws$direct$ws)?[}]$ws$"
  if ! [[ "$mcp_out" =~ $pattern ]]; then
    pattern="^$ws[{]$ws$direct$ws,$ws$field$ws[}]$ws$"
    [[ "$mcp_out" =~ $pattern ]] || return 1
  fi
  url="\${BASH_REMATCH[1]}"
  endpoint='^https?://(127[.]0[.]0[.]1|localhost|\\[::1\\])(:([1-9][0-9]{0,4}))?(/[a-zA-Z0-9_-]+)*/mcp$'
  [[ "$url" =~ $endpoint ]] && (( \${BASH_REMATCH[3]:-0} <= 65535 )) && [[ "$url" != */mcp/up/* ]]
}
_ichor_mcp_url 2>/dev/null || { echo "@err url"; exit 1; }
unset -f _ichor_mcp_url`
