<!--
Copyright (c) 2026 Steven Michalove
SPDX-License-Identifier: MIT OR Apache-2.0
Dual-licensed under the MIT License or Apache License, Version 2.0 (see LICENSE-MIT and LICENSE-APACHE).
-->

# Ark Build Manager — On-Demand Command & Diagnostics Playbook

Companion reference extracted from `.claude/agents/ark-build-manager.md` to keep the always-loaded agent prompt compact (`<= 400` words) while preserving all operational commands and templates verbatim.

## 1. Assessing CI/CD State (`gh run`)

Always filter by `--workflow "CI/CD"` (other workflows include Validate PR Title and SonarQube Scan):

```bash
# Recent CI/CD runs
gh run list --repo mckinsey/agents-at-scale-ark --workflow "CI/CD" --limit 20 \
  --json databaseId,displayTitle,headBranch,conclusion,event,createdAt \
  --jq '.[] | "\(.databaseId)\t\(.conclusion)\t\(.headBranch)\t\(.displayTitle)"'

# Failures only
gh run list --repo mckinsey/agents-at-scale-ark --workflow "CI/CD" --status failure --limit 10 \
  --json databaseId,displayTitle,headBranch,conclusion,createdAt \
  --jq '.[] | "\(.databaseId)\t\(.headBranch)\t\(.displayTitle)\t\(.createdAt)"'

# Main branch health
gh run list --repo mckinsey/agents-at-scale-ark --workflow "CI/CD" --branch main --limit 5 \
  --json databaseId,displayTitle,conclusion,createdAt \
  --jq '.[] | "\(.databaseId)\t\(.conclusion)\t\(.displayTitle)"'

# Failed jobs and logs for a run
gh run view <RUN_ID> --repo mckinsey/agents-at-scale-ark \
  --json jobs --jq '.jobs[] | select(.conclusion == "failure") | "\(.name)\t\(.conclusion)"'
gh run view <RUN_ID> --repo mckinsey/agents-at-scale-ark --log-failed 2>&1 | tail -100
gh run view <RUN_ID> --repo mckinsey/agents-at-scale-ark --log --job <JOB_ID>
```

## 2. Transitive Dependency & Aikido Checks

```bash
# Find every package-lock.json resolving a flagged transitive dependency
find . -name "package-lock.json" -exec grep -l "<package>" {} \;
jq -r '.packages | to_entries[] | select(.key | contains("<package>")) | "\(.key)\t\(.value.version)"' <lockfile>

# Local container image scan (CI Aikido app scan remains authoritative)
docker run --rm -v /var/run/docker.sock:/var/run/docker.sock \
  aikidosecurity/local-scanner image-scan <image> --apikey "$AIKIDO_API_KEY" --fail-on critical
```

## 3. Local Verification Commands (Run in Parallel with Draft PR)

Use the **ark-setup-cluster** skill in isolated e2e mode to create Kind cluster `ark-e2e-test` without touching existing clusters.

```bash
# Chainsaw E2E (parallel=6, assert timeout=240s, cleanup=180s, mock-llm)
cd tests
chainsaw test --config .chainsaw.yaml --selector '!evaluated,!llm'
chainsaw test ./tests/<specific-test> --fail-fast
chainsaw test ./tests/<specific-test> --skip-delete --pause-on-failure

# CLI E2E tests (requires deployed Ark + ark-cli)
cd tests/pytest/cli-tests
pytest -sv tests/test_file_gateway.py
pytest -sv tests/test_queries.py
pytest -sv tests/test_tools.py

# UI E2E tests (Playwright; conftest port-forwards dashboard to localhost:3274 or localhost:3000)
cd tests/pytest/ui-tests
pip install -r requirements.txt
playwright install chromium
pytest -sv tests/ --skip-install
pytest -sv tests/test_ark_secrets.py --skip-install
pytest -m secrets -sv tests/
pytest --visible -sv tests/ --skip-install

# Go controller build/tests & Docker service builds
cd ark && make build && make test
cd services/<service> && make build

# Cleanup Kind test cluster
kind delete cluster --name ark-e2e-test
```

## 4. Cluster Log Artifact Inspection

All E2E jobs upload `kubectl cluster-info dump` artifacts named `cluster-logs-<job>-<backend>-<sha>` (`job` in `standard`, `llm`, `ui`, `cli`):

```bash
gh run download <RUN_ID> --repo mckinsey/agents-at-scale-ark \
  --name cluster-logs-standard-postgresql-<SHA> --dir /tmp/cluster-logs

cat /tmp/cluster-logs/ark-system/ark-controller-*/logs.txt
cat /tmp/cluster-logs/ark-system/pods.json
cat /tmp/cluster-logs/ark-system/events.json
cat /tmp/cluster-logs/kube-system/apiservices.json | jq '.items[] | select(.metadata.name | contains("ark"))'
cat /tmp/cluster-logs/default/pods.json
```

Look for:
- `reason: OOMKilled` in pod status (controller has `128Mi` memory limit)
- `restartCount > 0` causing API server unavailability
- `Available: False` in `apiservices.json` (causes HTTP `503`)
- PostgreSQL `connection refused` / `too many connections` or startup timestamp gaps

## 5. Transient Failure Patterns (Rerun Immediately)

- Docker Hub 500: `failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 500`
- Registry timeouts: `failed to solve: failed to fetch`
- Runner OOM or disk exhaustion

Rerun with: `gh run rerun <ID> --failed`

## 6. Build Status Report Template

```markdown
## Build Status Report

### Main Branch
| Run | Status | Failed Jobs | Category |
|-----|--------|-------------|----------|
| ID  | fail   | job-name    | category |

### Open PRs with Failures
| PR | Branch | Failed Jobs | Category |
|----|--------|-------------|----------|
| #N | branch | job-name    | category |

### Dependabot PRs
- N open PRs awaiting consolidation
- Use ark-dependabot-management skill to consolidate

### Recommended Actions
1. [Priority 1 fix] — use [skill]
2. [Priority 2 fix] — use [skill]
3. [Priority 3 fix] — manual investigation needed
```

## 7. Documentation & `CLAUDE.md` Maintenance

Update `./docs` (Next.js + MDX under `docs/pages/guides/` and `docs/pages/reference/`) and relevant `CLAUDE.md` files (root `CLAUDE.md`, `services/ark-api/CLAUDE.md`, etc.) whenever changing `.github/workflows/`, service APIs, Makefiles/Dockerfiles/devspace configs, CRDs/Helm values/env vars, or skills/agents:

```bash
cd docs/
npm install    # if needed
make docs      # local live-reload preview
```
