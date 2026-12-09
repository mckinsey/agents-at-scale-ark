#!/usr/bin/env bash
set -u

kind=$1
url=$2
want=$3
message=${4:-}
attempts=${ATTEMPTS:-1}
name="allowlist-$RANDOM$RANDOM"

manifest() {
  if [ "$kind" = model ]; then
    cat <<EOF
apiVersion: ark.mckinsey.com/v1alpha1
kind: Model
metadata:
  name: $name
spec:
  provider: openai
  model:
    value: gpt-4.1-mini
  config:
    openai:
      baseUrl:
        value: "$url"
      apiKey:
        value: test
EOF
  elif [ "$kind" = mcpserver ]; then
    cat <<EOF
apiVersion: ark.mckinsey.com/v1alpha1
kind: MCPServer
metadata:
  name: $name
spec:
  address:
    value: "$url"
  transport: http
  pollInterval: 1h
EOF
  else
    cat <<EOF
apiVersion: ark.mckinsey.com/v1alpha1
kind: Tool
metadata:
  name: $name
spec:
  type: http
  description: model URL allowlist check
  http:
    url: "$url"
EOF
  fi
}

for i in $(seq 1 "$attempts"); do
  out=$(manifest | kubectl create -n "$NAMESPACE" -f - 2>&1)
  rc=$?
  if [ $rc -eq 0 ]; then
    kubectl delete "$kind" "$name" -n "$NAMESPACE" --ignore-not-found --wait=false >/dev/null
  fi
  if [ "$want" = admit ] && [ $rc -eq 0 ]; then
    echo "admitted as expected: $kind $url"
    exit 0
  fi
  if [ "$want" = reject ] && [ $rc -ne 0 ] && printf '%s' "$out" | grep -qF "$message"; then
    echo "rejected as expected: $kind $url: $message"
    exit 0
  fi
  [ "$i" -lt "$attempts" ] && sleep 3
done

echo "unexpected result for $kind $url (want $want${message:+ with \"$message\"}): rc=$rc"
echo "$out"
exit 1
