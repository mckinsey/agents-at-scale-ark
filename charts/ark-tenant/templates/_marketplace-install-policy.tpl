{{/*
ValidatingAdmissionPolicy that protects the marketplace installer service account of
one tenant namespace. marketplace-install.yaml renders it twice: as a resource of the
release and as a -bootstrap copy in a pre-install and pre-upgrade hook, so a copy exists
before the installer account whenever the account is first created.

Who sends the requests it looks at:
- the installer service account: helm runs as it inside the install pod (pod-name
  extra), and ark-api impersonates it to read and dry-run (no extra), as can anyone
  with impersonate on the namespace's service accounts;
- ark-api's own service account, which creates the install Job and holds the install
  lock Lease;
- Kubernetes controllers, which create the pods of workloads and garbage collect them;
  only the job controller may create pods as the installer, for an install Job;
- tenant users, who may create Jobs, Deployments and Secrets with the tenant Role, and
  pick any service account of the namespace for them;
- cluster admins, who get no exception either.
*/}}
{{- define "ark-tenant.marketplaceInstall.policy" -}}
{{- $root := .root }}
{{- $name := printf "%s%s" (include "ark-tenant.marketplaceInstall.policyName" $root) .suffix }}
{{- $fullname := include "ark-tenant.fullname" $root }}
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: {{ $name }}
  labels:
    {{- include "ark-tenant.labels" $root | nindent 4 }}
  {{- with .policyAnnotations }}
  annotations:
    {{- toYaml . | nindent 4 }}
  {{- end }}
spec:
  failurePolicy: Fail
  {{- /* Requests the policy sees. Each validation below narrows them to its own case. */}}
  matchConstraints:
    resourceRules:
    - apiGroups: [""]
      apiVersions: ["v1"]
      operations: [CREATE, UPDATE]
      resources: [pods, secrets, replicationcontrollers]
    - apiGroups: [batch]
      apiVersions: ["v1"]
      operations: [CREATE, UPDATE]
      resources: [jobs, cronjobs]
    - apiGroups: [apps]
      apiVersions: ["v1"]
      operations: [CREATE, UPDATE]
      resources: [deployments, statefulsets, daemonsets, replicasets]
    - apiGroups: [rbac.authorization.k8s.io]
      apiVersions: ["v1"]
      operations: [CREATE, UPDATE, DELETE]
      resources: [roles, rolebindings]
    - apiGroups: [""]
      apiVersions: ["v1"]
      operations: [DELETE]
      resources: [secrets]
    - apiGroups: [""]
      apiVersions: ["v1"]
      operations: [CREATE]
      resources: [serviceaccounts/token]
    - apiGroups: [coordination.k8s.io]
      apiVersions: ["v1"]
      operations: [CREATE, UPDATE, DELETE]
      resources: [leases]
  variables:
  {{- /*
     The name of the object, empty for a collection delete. Like subResource, the field
     is missing rather than empty when there is no name.
  */}}
  - name: requestName
    expression: "has(request.name) ? request.name : ''"
  {{- /*
     Writes to the install lock Lease. A DELETE without a name is a collection delete,
     which would remove the lock too.
  */}}
  - name: isLock
    expression: >-
      request.resource.group == 'coordination.k8s.io' &&
      (request.operation == 'DELETE'
        ? (variables.requestName == '' || variables.requestName == {{ include "ark-tenant.marketplaceInstall.lockName" $root | squote }})
        : object.metadata.name == {{ include "ark-tenant.marketplaceInstall.lockName" $root | squote }})
  {{- /*
     Requests on workload kinds and Secrets: the only objects here that can run code
     or carry a token as a service account. subResource is missing, not empty, on
     requests without one, so it needs has().
  */}}
  - name: isWorkload
    expression: "request.resource.group in ['', 'batch', 'apps'] && (!has(request.subResource) || request.subResource == '')"
  {{- /*
     TokenRequests. A token from one is not bound to a pod, so it carries no pod-name
     extra and would skip every install pod rule below.
  */}}
  - name: isTokenRequest
    expression: "request.resource.resource == 'serviceaccounts' && has(request.subResource) && request.subResource == 'token'"
  {{- /* DELETE requests carry no object, so the rules that read object skip them. */}}
  - name: isDelete
    expression: "request.operation == 'DELETE'"
  {{- /* ark-api's own service account: it creates the install Job and is the only holder of the install lock. */}}
  - name: arkApiUser
    expression: {{ include "ark-tenant.marketplaceInstall.arkApiUsername" $root | squote | quote }}
  {{- /*
     The installer service account. Helm runs as it inside the install pod.
  */}}
  - name: installer
    expression: {{ include "ark-tenant.marketplaceInstaller.serviceAccount" $root | squote | quote }}
  {{- /* The username of the installer service account. */}}
  - name: installerUser
    expression: {{ include "ark-tenant.marketplaceInstaller.username" $root | squote | quote }}
  {{- /*
     Controllers that update the objects of a workload, for example to drop finalizers,
     or strip owner references while garbage collecting. They act on objects someone
     else created, and that creation went through the rules below.
  */}}
  - name: controllers
    expression: >-
      ['system:kube-controller-manager',
       'system:serviceaccount:kube-system:job-controller',
       'system:serviceaccount:kube-system:cronjob-controller',
       'system:serviceaccount:kube-system:replicaset-controller',
       'system:serviceaccount:kube-system:deployment-controller',
       'system:serviceaccount:kube-system:statefulset-controller',
       'system:serviceaccount:kube-system:daemon-set-controller',
       'system:serviceaccount:kube-system:replication-controller',
       'system:serviceaccount:kube-system:generic-garbage-collector']
  {{- /*
     The pod template of the object, wherever its kind keeps it. Null for Secrets and
     for objects without a template.
  */}}
  - name: podSpec
    expression: >-
      object.kind == 'Pod' ? object.spec :
      object.kind == 'CronJob' ? object.spec.jobTemplate.spec.template.spec :
      object.kind == 'Secret' ? null :
      has(object.spec.template) && has(object.spec.template.spec) ? object.spec.template.spec : null
  {{- /*
     The object runs as the installer service account, through serviceAccountName or
     the legacy serviceAccount field, or it is a token Secret for that account.
  */}}
  - name: usesInstaller
    expression: >-
      object.kind == 'Secret'
        ? (object.type == 'kubernetes.io/service-account-token' &&
           has(object.metadata.annotations) &&
           'kubernetes.io/service-account.name' in object.metadata.annotations &&
           object.metadata.annotations['kubernetes.io/service-account.name'] == variables.installer)
        : (variables.podSpec != null &&
           ((has(variables.podSpec.serviceAccountName) && variables.podSpec.serviceAccountName == variables.installer) ||
            (has(variables.podSpec.serviceAccount) && variables.podSpec.serviceAccount == variables.installer)))
  {{- /*
     Install Jobs are named after this prefix, the JOB_PREFIX of ark-api's
     marketplace_install constants. The identity policy uses it too.
  */}}
  - name: installJobPrefix
    expression: "'marketplace-install-'"
  {{- /*
     The pod belongs to an install Job. Together with the rule that only ark-api creates
     such Jobs, this keeps a workload created while the policy was not yet in force, for
     example in the second after the flag is turned on, from getting pods as the installer.
  */}}
  - name: ownedByInstallJob
    expression: >-
      has(object.metadata.ownerReferences) &&
      object.metadata.ownerReferences.exists(r, r.kind == 'Job' && r.name.startsWith(variables.installJobPrefix))
  {{- /*
     Who may use the installer service account: ark-api's own service account creating
     an install Job, the job controller creating that Job's pods and, to update objects
     that already exist, the controllers. Not the installer itself: an impersonated
     request looks the same whoever impersonates, and the edit and admin ClusterRoles
     can impersonate any service account of the namespace. Nobody may create token
     Secrets for it.
  */}}
  - name: trusted
    expression: >-
      (object.kind == 'Job' && request.operation == 'CREATE' && request.userInfo.username == variables.arkApiUser &&
       has(object.metadata.name) && object.metadata.name.startsWith(variables.installJobPrefix)) ||
      (object.kind == 'Pod' && request.operation == 'CREATE' && variables.ownedByInstallJob &&
       request.userInfo.username in ['system:serviceaccount:kube-system:job-controller', 'system:kube-controller-manager']) ||
      (object.kind != 'Secret' && request.operation == 'UPDATE' && request.userInfo.username in variables.controllers)
  {{- /*
     The request comes from helm inside the install pod: the installer account with a
     token bound to a pod, which carries the pod-name extra. Impersonated requests have
     no extra. has() is required: without extras the field is missing,
     reading it errors and, with failurePolicy Fail, every such request would be denied.
  */}}
  - name: fromInstallPod
    expression: >-
      request.userInfo.username == variables.installerUser &&
      has(request.userInfo.extra) &&
      'authentication.kubernetes.io/pod-name' in request.userInfo.extra
  {{- /*
     Roles of this tenant chart. Binding one is as good as holding its rules: the
     impersonate Role, for one, makes the subject an admin of the namespace.
  */}}
  - name: tenantRoles
    expression: >-
      [{{ printf "%s-role" $fullname | squote }},
       {{ printf "%s-marketplace-installer" $fullname | squote }},
       {{ printf "%s-marketplace-installer-extra" $fullname | squote }},
       {{ printf "%s-marketplace-impersonate" $fullname | squote }},
       {{ printf "%s-marketplace-lock" $fullname | squote }},
       {{ printf "%s-marketplace-jobs" $fullname | squote }}]
  {{- /* Roles and RoleBindings of this tenant chart, which the install pod may not change or delete. */}}
  - name: tenantBindings
    expression: >-
      variables.tenantRoles +
      [{{ printf "%s-rolebinding" $fullname | squote }},
       {{ printf "%s-marketplace-installer-admin" $fullname | squote }}]
  {{- /*
     RoleBinding subjects a chart may use: service accounts of this namespace and users
     outside system:. Groups are refused.
  */}}
  - name: safeSubjects
    expression: >-
      object.kind != 'RoleBinding' || !has(object.subjects) ||
      object.subjects.all(s,
        (s.kind == 'ServiceAccount' && (!has(s.namespace) || s.namespace == request.namespace)) ||
        (s.kind == 'User' && !s.name.startsWith('system:')))
  {{- /*
     Role rules a chart may create: nothing on RBAC, no wildcards on resources or
     subresources, nothing on Secrets (even read access would expose the personal
     secrets of the namespace to the chart's pods), nothing that runs code in another
     pod or mints tokens, and no impersonate, escalate or bind. RBAC escalation checks
     already refuse rules the installer does not hold; these cover what admin grants.
  */}}
  - name: safeRules
    expression: >-
      object.kind != 'Role' || !has(object.rules) ||
      object.rules.all(r,
        !(has(r.apiGroups) && r.apiGroups.exists(g, g == 'rbac.authorization.k8s.io' || g == '*')) &&
        !(has(r.resources) && r.resources.exists(x, x == '*' || x.startsWith('*/') || x.endsWith('/*') ||
          x == 'secrets' || x.startsWith('secrets/') ||
          x in ['pods/exec', 'pods/attach', 'pods/ephemeralcontainers', 'serviceaccounts/token'])) &&
        !r.verbs.exists(v, v in ['*', 'impersonate', 'escalate', 'bind']))
  {{- /*
     Secrets that pass for personal ones: the u-<16 hex>- name of a personal secret, or
     an ark.mckinsey.com/scope label other than shared.
  */}}
  - name: reservedSecret
    expression: >-
      object.kind == 'Secret' &&
      ((has(object.metadata.name) && object.metadata.name.matches('^u-[0-9a-f]{16}-')) ||
       (has(object.metadata.labels) && 'ark.mckinsey.com/scope' in object.metadata.labels &&
        object.metadata.labels['ark.mckinsey.com/scope'] != 'shared'))
  {{- /* The same test on the stored Secret of a DELETE. */}}
  - name: reservedOldSecret
    expression: >-
      request.resource.resource == 'secrets' && oldObject != null &&
      (oldObject.metadata.name.matches('^u-[0-9a-f]{16}-') ||
       (has(oldObject.metadata.labels) && 'ark.mckinsey.com/scope' in oldObject.metadata.labels &&
        oldObject.metadata.labels['ark.mckinsey.com/scope'] != 'shared'))
  validations:
  {{- /*
     Tenant users, cluster admins and whoever impersonates the installer may not run
     workloads or create token Secrets as the installer. Only ark-api, for the install
     Job, and the controllers may.
  */}}
  - expression: "!variables.isWorkload || variables.isDelete || !variables.usesInstaller || variables.trusted"
    message: {{ printf "only ark-api may start the install Job as %s, and nobody may create token Secrets for it" (include "ark-tenant.marketplaceInstaller.serviceAccount" $root) | quote }}
  {{- /*
     ark-api's service account may start workloads here only as the install Job, so its
     right to create Jobs does not let it run as other service accounts of the namespace.
  */}}
  - expression: >-
      request.userInfo.username != variables.arkApiUser || !variables.isWorkload || variables.isDelete ||
      object.kind == 'Secret' || (object.kind == 'Job' && variables.usesInstaller)
    message: {{ printf "ark-api may only start Jobs that run as %s" (include "ark-tenant.marketplaceInstaller.serviceAccount" $root) | quote }}
  {{- /*
     Only ark-api may create, update or delete the install lock. The namespace controller
     may delete it when the namespace goes away, and kube-controller-manager covers
     distributions that run every controller under that one identity.
  */}}
  - expression: >-
      !variables.isLock ||
      request.userInfo.username == variables.arkApiUser ||
      (request.operation == 'DELETE' &&
       request.userInfo.username in ['system:serviceaccount:kube-system:namespace-controller', 'system:kube-controller-manager'])
    message: "only ark-api may hold or release the marketplace install lock"
  {{- /*
     Helm in the install pod may not start workloads or create token Secrets as the
     installer: a chart would keep its permissions for good.
  */}}
  - expression: "!variables.fromInstallPod || !variables.isWorkload || variables.isDelete || !variables.usesInstaller"
    message: {{ printf "a chart may not run workloads or mint tokens as %s" (include "ark-tenant.marketplaceInstaller.serviceAccount" $root) | quote }}
  {{- /*
     Helm in the install pod may not bind ClusterRoles or the tenant chart's Roles, and
     may bind only service accounts of this namespace or users outside system:. A Role
     that someone else created in the namespace can still be bound: the policy cannot
     tell it apart from one the chart created.
  */}}
  - expression: >-
      !variables.fromInstallPod || variables.isDelete || object.kind != 'RoleBinding' ||
      (object.roleRef.kind == 'Role' && !(object.roleRef.name in variables.tenantRoles) && variables.safeSubjects)
    message: "a chart may not bind ClusterRoles or the tenant chart's Roles, and may bind only service accounts of this namespace or users outside system:"
  {{- /* Helm in the install pod may not create Roles with the rules safeRules refuses. */}}
  - expression: "!variables.fromInstallPod || variables.isDelete || variables.safeRules"
    message: "a chart may not create Roles over RBAC, Secrets, wildcards, pods/exec, pods/attach, pods/ephemeralcontainers, serviceaccounts/token, impersonate, escalate or bind"
  {{- /* Helm in the install pod may not create Secrets that pass for personal secrets. */}}
  - expression: "!variables.fromInstallPod || variables.isDelete || !variables.reservedSecret"
    message: "a chart may not create Secrets with a personal secret name or a non-shared ark.mckinsey.com/scope label"
  {{- /*
     Helm in the install pod may not delete the tenant chart's RBAC or personal secrets,
     nor whole collections, whose members it cannot see.
  */}}
  - expression: >-
      !variables.fromInstallPod || !variables.isDelete || variables.isLock ||
      (variables.requestName != '' &&
       !(request.resource.group == 'rbac.authorization.k8s.io' && variables.requestName in variables.tenantBindings) &&
       !variables.reservedOldSecret)
    message: "a chart may not delete the tenant chart's RBAC, personal secrets or whole collections"
  {{- /* Helm in the install pod may not change the tenant chart's Roles and RoleBindings. */}}
  - expression: >-
      !variables.fromInstallPod || request.operation != 'UPDATE' ||
      !(request.resource.group == 'rbac.authorization.k8s.io' && variables.requestName in variables.tenantBindings)
    message: "a chart may not change the tenant chart's RBAC"
  {{- /*
     The installer may not request tokens, for itself or for any other service account.
     Helm never needs one, and the projected token of the install pod comes from the
     kubelet, which asks with its node identity.
  */}}
  - expression: "!variables.isTokenRequest || request.userInfo.username != variables.installerUser"
    message: "the marketplace installer may not request service account tokens"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: {{ $name }}
  labels:
    {{- include "ark-tenant.labels" $root | nindent 4 }}
  {{- with .bindingAnnotations }}
  annotations:
    {{- toYaml . | nindent 4 }}
  {{- end }}
spec:
  policyName: {{ $name }}
  {{- /*
     Enforcing, on this namespace only. ark-api checks these fields before it enables
     installs, so keep the binding free of resourceRules and objectSelector.
  */}}
  validationActions: [Deny]
  matchResources:
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: {{ $root.Release.Namespace }}
{{- end }}
