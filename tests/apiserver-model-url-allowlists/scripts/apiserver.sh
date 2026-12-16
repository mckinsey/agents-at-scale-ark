#!/usr/bin/env bash
set -euo pipefail

chart="$(cd "$(dirname "$0")/../../../ark/dist/chart-apiserver" && pwd)"

wait_ready() {
  kubectl -n ark-system rollout status deployment/ark-apiserver --timeout=150s
  kubectl wait --for=condition=Available apiservice/v1alpha1.ark.mckinsey.com --timeout=60s
}

case "$1" in
  allowlists)
    helm upgrade ark-apiserver "$chart" --namespace ark-system --reuse-values \
      --set modelUrlSecurity.domainWhitelist.enabled="$2" \
      --set modelUrlSecurity.privateIPAllowlist.enabled="$2"
    wait_ready
    ;;
  restart)
    kubectl -n ark-system rollout restart deployment/ark-apiserver
    wait_ready
    ;;
  env)
    kubectl -n ark-system get deployment ark-apiserver \
      -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}={.valueFrom.configMapKeyRef.name}/{.valueFrom.configMapKeyRef.key}{"\n"}{end}' \
      | grep -E '^(WHITELISTED_MODEL_DOMAINS|ALLOWED_PRIVATE_IP_RANGES)=' || true
    ;;
  policy)
    selector=$(kubectl -n ark-system get deployment ark-apiserver -o jsonpath='{.spec.selector.matchLabels}' \
      | jq -r 'to_entries | map("\(.key)=\(.value)") | join(",")')
    pods=$(kubectl -n ark-system get pods -l "$selector" -o json \
      | jq -r '.items[] | select(.metadata.deletionTimestamp == null) | .metadata.name')
    [ -n "$pods" ] || { echo "no running ark-apiserver pods"; exit 1; }
    for pod in $pods; do
      line=$(kubectl -n ark-system logs "$pod" -c manager | grep '"model URL policy"' | tail -1 || true)
      echo "$pod: $line"
      printf '%s' "$line" | grep -qF "\"allowedDomains\":$2,\"allowedPrivateIPRanges\":$3" || exit 1
    done
    ;;
esac
