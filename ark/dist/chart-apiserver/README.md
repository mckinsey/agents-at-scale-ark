# ark-apiserver

Helm chart for the aggregated API server that backs the `ark.mckinsey.com` API groups when the storage backend is `postgresql`. Pairs with the `ark-controller` chart, which runs the reconciler manager.

## Quickstart

```bash
helm upgrade --install ark-apiserver ./dist/chart-apiserver \
  --namespace ark-system \
  --create-namespace \
  --set image.repository=<registry>/ark-controller \
  --set image.tag=<tag> \
  --set postgresql.host=ark-storage-dev \
  --set postgresql.user=postgres \
  --set postgresql.passwordSecretName=ark-storage-dev-password
```

## Operational notes

### Authentication, authorization and TLS

Requests are authenticated and authorized against the kube-apiserver (TokenReview + SubjectAccessReview), so Kubernetes RBAC applies to direct service access, not only to the kubectl path. The chart ships the required `system:auth-delegator` and `extension-apiserver-authentication-reader` bindings.

With `certManager.enabled` (default `true`, requires cert-manager) the serving certificate is issued by cert-manager and its CA is injected into the APIServices, so the kube-apiserver verifies the aggregated apiserver's identity. Set `certManager.enabled=false` to fall back to an ephemeral self-signed certificate with `insecureSkipTLSVerify` on the APIServices.

`networkPolicy.enabled=true` adds an ingress policy for the serving and health ports; restrict serving-port sources with `networkPolicy.extraIngressFrom`.

### Audit log

`audit.enabled` (default `true`) makes the aggregated apiserver emit its own Kubernetes audit trail as JSON on stdout, collected like any other pod log. Because the records are produced in-process, they cover requests arriving over the **direct service path**, which never transits the main kube-apiserver. Audit does not depend on the host's Kubernetes version.

A policy file is **mandatory** whenever audit is enabled — the upstream audit backend records nothing without one — so the apiserver refuses to start rather than report audit as active while emitting nothing. The chart always mounts one.

- `audit.level` (default `Metadata`) sets the catch-all rule: `None`, `Metadata`, `Request` or `RequestResponse`. An unknown value is rejected at template time. `Request`/`RequestResponse` include request and response bodies, which for Ark means Query `.spec.input` and model output reach your log pipeline — treat that as a data classification decision.
- `audit.policy` supplies a complete `audit.k8s.io/v1` Policy and overrides `audit.level` **and** the default exclusions; you then own the whole policy.

The default policy emits one record per Ark API request (`omitStages: [RequestReceived]`) and drops health probes, metrics scrapes and discovery polls, which are continuous background traffic with no audit value.

### Admission enforcement

The main kube-apiserver does not run its webhook chain on aggregated resources, so Kyverno, OPA/Gatekeeper and any other `ValidatingWebhookConfiguration` never fire on `ark.mckinsey.com` resources *via the host*. This apiserver can enforce policy itself, two independent ways — in-process CEL (`policy.cel.enabled`, on by default) and the webhook chain (`policy.thirdPartyWebhooks.enabled`, off by default). Both cover the direct service path.

Each mechanism takes the same two knobs. `enabled` wires it; `required` decides what happens when it cannot be wired. They are separate per mechanism because the two fail for unrelated reasons and a deployment can depend on either alone — an external engine can be the compliance control on Ark resources in a cluster that uses no CEL policy at all. Setting `required: true` on a mechanism whose `enabled` is `false` is rejected at template time.

A Kubernetes-native [`ValidatingAdmissionPolicy`](https://kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/) (CEL) is evaluated in-process and requires the **host cluster at k8s ≥1.30**.

- `policy.cel.enabled` (default `true`) — set `false` to skip CEL enforcement entirely, which also drops the cluster-wide watch on `validatingadmissionpolicies`, `validatingadmissionpolicybindings` and `namespaces` along with its RBAC. For deployments that would rather the apiserver not read cluster-scoped policy objects at all. Ark's in-process validation and audit are unaffected.
- `policy.cel.required` (default `false`) — when false the apiserver still starts if CEL enforcement cannot be wired (older host, a discovery probe that never succeeded, or missing RBAC) and logs the reason. Set it `true` where policy is a compliance control: startup then fails loudly instead of serving unenforced, which is otherwise visible only in the logs.

`required` means the same thing at runtime as it does at startup, for either mechanism:

| | startup | runtime (informers stall — revoked RBAC, blocked egress, swapped ServiceAccount) |
|---|---|---|
| `required: false` | log the reason, serve unenforced | admit without CEL evaluation, serve unenforced |
| `required: true` | fail startup | fail closed (upstream 10s wait, then `Forbidden`) |

The best-effort path is a decorator around that mechanism's plugins, applied per mechanism so requiring one does not harden the other. It exists because the upstream plugins do not degrade — it holds each write in `WaitForReady` for 10s and then rejects it. The decorator's readiness check approximates the plugin's own (informer `HasSynced` rather than the plugin's internal ready func) and is deliberately biased toward "not ready": a false negative skips enforcement for one request, a false positive is the 10s stall it exists to avoid.

**Alert on `ark_apiserver_admission_enforcement_active`.** One series per mechanism (`mechanism="cel"`, `mechanism="webhooks"`), `1` only while that mechanism is wired *and* its informers have synced — so `min(ark_apiserver_admission_enforcement_active) == 0` catches either one lapsing. Both series are always exported, a mechanism that was never wired reporting `0` rather than going absent. The kubelet readiness probe deliberately stays on `:8081` (controller-runtime's health server) rather than the aggregated apiserver's own `/readyz` on `:6443` — pointing it at `:6443` would gate Service endpoint membership on informer sync, taking reads down too on a deployment that opted into serving unenforced. The metric gives the same signal without the blast radius. If you do move the probe for a `required: true` deployment, pick `failureThreshold`/`periodSeconds` deliberately: the defaults (3 × 10s) mean a ~30s sync blip takes the whole API down, reads included.

### Model URL allowlists

Admission of Models, HTTP Tools and A2AServer, MCPServer and ExecutionEngine addresses runs here on the `postgresql` backend, so this chart needs the same `modelUrlSecurity` values as the `ark-controller` and `ark-completions` charts. `modelUrlSecurity.domainWhitelist.enabled` and `modelUrlSecurity.privateIPAllowlist.enabled` (both default `false`) set `WHITELISTED_MODEL_DOMAINS` and `ALLOWED_PRIVATE_IP_RANGES` from the `model-url-security` ConfigMap in the release namespace. The `ark-controller` chart creates that ConfigMap; this chart only reads it. A missing ConfigMap or key leaves the default rules in place. The values are read at pod start, so restart the deployment after changing the ConfigMap. The apiserver logs the number of entries it loaded at startup (`model URL policy`). See [Model URL Security](https://mckinsey.github.io/agents-at-scale-ark/operations-guide/model-url-security/).

### Third-party policy engines (Kyverno, OPA/Gatekeeper)

`policy.thirdPartyWebhooks.enabled=true` runs the `ValidatingAdmissionWebhook` and `MutatingAdmissionWebhook` plugins in this apiserver, so webhook configurations registered by Kyverno, Gatekeeper and similar apply to Ark resources — on the proxied path *and* the direct service path.

Off by default, for two reasons worth understanding before enabling it:

- **It changes the write path.** Every matching webhook becomes a synchronous call on create/update. A webhook with `failurePolicy: Fail` couples Ark writes to that engine's availability, where today Ark's validation is in-process with no network hop.
- **It requires the controller chart at `storage.backend=postgresql`.** That is what stops Ark's own webhook configurations from being rendered. Left in place they would make Ark's validation run twice — once in-process in the storage path, once over the webhook — and re-introduce the `failurePolicy: Fail` coupling for Ark's own validation. On the etcd backend they are still rendered and still needed, since Ark resources are CRDs there.

Enabling it adds a second ClusterRole, `ark-apiserver-admission-webhooks`, granting read on `validatingwebhookconfigurations`, `mutatingwebhookconfigurations` and `namespaces` — the plugins' informers, plus `namespaces` because webhook matching evaluates `namespaceSelector`. These go through the same preflight and best-effort degradation as the policy watches, governed by `policy.thirdPartyWebhooks.required` rather than the CEL flag: a missing `ark-apiserver-admission-webhooks` ClusterRoleBinding logs and degrades at `required: false`, and fails startup at `required: true`.

Before wiring either mechanism the apiserver runs a `SelfSubjectAccessReview` for each of its watches. A missing or deleted `ark-apiserver-admission-policy` ClusterRoleBinding therefore lands on the same fallback as an unsupported host, naming the binding — rather than leaving the plugin's informers unable to sync, which upstream turns into a 10-second stall and an opaque `Forbidden` on **every write**. The review needs no extra RBAC (`system:basic-user` grants it to all authenticated identities). It confirms the grant exists at startup only; a binding removed while the process is running still fails at request time, which is what that mechanism's `required` is for.
- `policy.extraParamRules` — extra RBAC rules for policies that use `paramKind`. The plugin builds a dynamic informer per `paramKind` and the policy silently never matches if it cannot read that resource. ConfigMaps and Secrets are already covered by the parameter-resolution role, so ConfigMap-based params work out of the box; **any other `paramKind` needs a rule here.**

### Metrics

`metrics.enabled=true` (default `false`) serves Prometheus metrics on `metrics.port` (default `8443`) and adds a `metrics` port to the Service (and to the NetworkPolicy when enabled). The endpoint exposes the Ark apiserver collectors (`ark_apiserver_storage_*`, `ark_apiserver_requests_*`, `ark_apiserver_admission_enforcement_active`), the watch broadcaster collectors (`ark_apiserver_watch_*`) and the PostgreSQL backend gauges:

- `ark_apiserver_wal_consumer_active` — `1` while the replica's WAL loop runs, including while it retries a failed connection, so it does not show a missing stream. Use `ark_apiserver_wal_last_message_timestamp_seconds` for that.
- `ark_apiserver_wal_last_message_timestamp_seconds` — staleness means the stream is wedged. `NaN` on a replica that has not received a WAL message, for example because no replication slot was free. Alert on `NaN` that lasts longer than startup.
- `ark_apiserver_replication_slot_lag_bytes` — WAL pinned by the replica's temporary slot; a climbing value is the disk-filling condition described under "Replication slot lifecycle". Sampled every 30s; `NaN` while the replica is not streaming. The query reads `pg_replication_slots`, which works for the slot owner by default — a locked-down role needs `GRANT pg_monitor TO <role>`.
- `ark_apiserver_db_pool_*` — connection pool stats (`sql.DBStats`); `wait_count_total` rising means pool exhaustion.

`metrics.secure=true` (default) serves HTTPS and requires a bearer token authorized via TokenReview/SubjectAccessReview; the RBAC is already covered by the `system:auth-delegator` binding. `metrics.serviceMonitor.enabled=true` renders a ServiceMonitor (requires the Prometheus Operator CRDs) scraping every `metrics.serviceMonitor.interval` (default `30s`).

### Replication slot lifecycle

Every replica opens its own **temporary** logical replication slot, named `ark_cdc_<pod>_<random>`, to drive its watch stream. Postgres drops a temporary slot when the connection closes, so a stopped or crashed replica never leaves a slot behind and `helm uninstall` needs no manual cleanup. A replica that reconnects relists every kind, so no change is missed across the gap.

Earlier versions created a persistent slot named `ark_cdc`. The apiserver drops it on startup once no replica holds it. Until the last older replica is gone it stays active and is retried every minute. To drop it by hand:

```sql
SELECT pg_drop_replication_slot('ark_cdc');
```

### Multi-replica behaviour

The chart defaults to two replicas, a PodDisruptionBudget (`minAvailable: 1`) and a `topologySpread` rule that prefers different nodes (`ScheduleAnyway`, so single-node clusters still schedule both pods). An unavailable aggregated apiserver degrades kube-apiserver discovery and garbage collection cluster-wide, so a single replica is a cluster-wide single point of failure. The PodDisruptionBudget is only rendered when `replicas` is greater than 1, so `replicas: 1` does not block `kubectl drain`.
All replicas serve API traffic and each one streams WAL through its own slot, so a watch served by any replica sees writes taken by any other typically well under a second. Writes do not call `pg_notify`. The periodic relist (~120s) remains as the backstop. No leader election is used.

### Watch cache

`watchCache.enabled=true` serves GET, LIST and WATCH from an in-memory cache in each replica, fed by that replica's WAL stream. Reads without a `resourceVersion`, writes, and requests that use field selectors other than `metadata.name` and `metadata.namespace` still go to PostgreSQL. WatchList requests (`sendInitialEvents=true`) are served by PostgreSQL. A replica reports not ready until every cache has loaded, for up to 60 seconds; after that it reports ready and reads from kinds whose cache has not loaded go to PostgreSQL. Each cache holds every object of every kind, so raise the memory limit to fit the whole data set. Off by default.

### Required PostgreSQL configuration

The database must allow logical replication. Typical settings:

```
wal_level = logical
max_replication_slots >= replicas + 2
max_wal_senders >= replicas + 2
```

The `ark-storage-dev` Helm chart in this repo sets these for development; production deployments must verify them on the managed postgres service. The two spare slots cover a rolling update, where old and new replicas hold slots at the same time, and a pod that died without closing its connection, whose slot stays active until Postgres notices (`wal_sender_timeout`, 60 s by default). If no slot is free, the replica keeps serving but its watches fall back to the ~120 s relist, and `ark_apiserver_wal_last_message_timestamp_seconds` stays `NaN`.
