# apiserver-model-url-allowlists

Checks that ark-apiserver applies the `modelUrlSecurity` allowlists at admission on the PostgreSQL backend (#4010).

## What it tests
- The chart's `modelUrlSecurity` values set `WHITELISTED_MODEL_DOMAINS` and `ALLOWED_PRIVATE_IP_RANGES` from the `model-url-security` ConfigMap, and the apiserver logs the loaded counts (`model URL policy`).
- Allowlists enabled with the ConfigMap missing, or with empty lists, keep the default rules.
- A ConfigMap change applies only after a restart.
- The private allowlist admits Models, HTTP Tools and MCPServer addresses inside the range and rejects the rest.
- The domain whitelist rejects other hosts at create, IP literals included, and rejects updates to a Model admitted before it was turned on.

## Requirements
- PostgreSQL backend, with ark-apiserver installed by Helm as release `ark-apiserver` in `ark-system`.
- No `model-url-security` ConfigMap in `ark-system` and `modelUrlSecurity` off on ark-apiserver before the run; the first step checks both and stops otherwise.
- `helm`, `kubectl` and `jq` on the runner.

The test upgrades and restarts the shared ark-apiserver, so it runs with `concurrent: false`. It sets the values back to `false` and deletes the ConfigMap at the end, even when a check fails.

## Running
```bash
chainsaw test --test-dir tests/apiserver-model-url-allowlists
```
