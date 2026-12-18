not_a_cel_error() {
  if echo "$1" | grep -qE "resulted in error|fails to evaluate"; then
    echo "denied by an expression error instead of a validation: $2"
    echo "$1"
    exit 1
  fi
}

denied() {
  policy=$1
  shift
  if out=$("$@" 2>&1); then
    echo "expected a denial from $policy: $*"
    echo "$out"
    exit 1
  fi
  if ! echo "$out" | grep -qE "ValidatingAdmissionPolicy '$policy(-bootstrap)?'"; then
    echo "denied, but not by $policy: $*"
    echo "$out"
    exit 1
  fi
  not_a_cel_error "$out" "$*"
}

denied_saying() {
  policy=$1
  message=$2
  shift 2
  if out=$("$@" 2>&1); then
    echo "expected a denial from $policy: $*"
    echo "$out"
    exit 1
  fi
  if ! echo "$out" | grep -qE "ValidatingAdmissionPolicy '$policy(-bootstrap)?'" || ! echo "$out" | grep -qF "$message"; then
    echo "denied, but not by $policy saying \"$message\": $*"
    echo "$out"
    exit 1
  fi
  not_a_cel_error "$out" "$*"
}

wait_enforced() {
  ns=$1
  for _ in $(seq 1 30); do
    if ! kubectl -n "$ns" create --dry-run=server -f manifests/installer-workloads/pod.yaml >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "policy in $ns not enforced after 30s"
  exit 1
}

denied_by() {
  policy=$1
  shift
  if out=$("$@" 2>&1); then
    echo "expected a denial from $policy: $*"
    echo "$out"
    exit 1
  fi
  if ! echo "$out" | grep -q "ValidatingAdmissionPolicy '$policy'"; then
    echo "denied, but not by $policy: $*"
    echo "$out"
    exit 1
  fi
  not_a_cel_error "$out" "$*"
}

wait_released() {
  ns=$1
  for _ in $(seq 1 30); do
    if sed 's/{name: uses-installer}/{generateName: released-}/' manifests/installer-workloads/deployment.yaml \
      | kubectl -n "$ns" create --dry-run=server -f - >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "policy in $ns still enforced after 30s"
  exit 1
}

eventually_denied_by() {
  policy=$1
  shift
  for _ in $(seq 1 30); do
    out=$("$@" 2>&1) && { echo "expected a denial from $policy: $*"; echo "$out"; exit 1; }
    if echo "$out" | grep -q "ValidatingAdmissionPolicy '$policy'"; then
      not_a_cel_error "$out" "$*"
      return 0
    fi
    sleep 1
  done
  echo "never denied by $policy: $*"
  echo "$out"
  exit 1
}
