{{/*
ValidatingAdmissionPolicy that keeps the identity of the marketplace installer service
account to the install pod. The edit and admin ClusterRoles let a user impersonate any
service account of the namespace and request tokens for it, and admission cannot tell
such a request from one ark-api makes. So whatever the requester, the installer may
write or connect to pods only from the install pod, where helm runs with a token bound
to the pod, and only the kubelet may request a token for it. Requests that only read or
dry-run stay open: ark-api reads the namespace and previews charts as the installer.

marketplace-install.yaml renders it twice, like the installer policy: as a resource of
the release and as a -bootstrap copy in a pre-install and pre-upgrade hook.
*/}}
{{- define "ark-tenant.marketplaceInstall.identityPolicy" -}}
{{- $root := .root }}
{{- $name := printf "%s%s" (include "ark-tenant.marketplaceInstall.identityPolicyName" $root) .suffix }}
{{- $installer := include "ark-tenant.marketplaceInstaller.serviceAccount" $root }}
{{- $installerUser := include "ark-tenant.marketplaceInstaller.username" $root }}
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
  {{- /*
     Every write in the namespace, since the installer is admin of it, plus connections
     to pods. Cluster-scoped writes match too: the installer has no business there.
  */}}
  matchConstraints:
    resourceRules:
    - apiGroups: ["*"]
      apiVersions: ["*"]
      operations: [CREATE, UPDATE, DELETE]
      resources: ["*/*"]
    - apiGroups: [""]
      apiVersions: ["v1"]
      operations: [CONNECT]
      resources: [pods/exec, pods/attach, pods/portforward, pods/proxy]
  {{- /* Everything else leaves the policy before any validation runs. */}}
  matchConditions:
  - name: installer-token-or-connect
    expression: >-
      request.userInfo.username == {{ $installerUser | squote }} ||
      request.operation == 'CONNECT' ||
      (request.resource.group == '' && has(request.subResource) &&
       ((request.resource.resource == 'serviceaccounts' && request.subResource == 'token') ||
        (request.resource.resource == 'pods' && request.subResource == 'ephemeralcontainers')))
  variables:
  - name: requestName
    expression: "has(request.name) ? request.name : ''"
  {{- /*
     helm inside the install pod: the installer with a token bound to a pod, which
     carries the pod-name extra. Impersonation cannot add it without impersonate on
     userextras, and a token from a TokenRequest has none.
  */}}
  - name: fromInstallPod
    expression: >-
      has(request.userInfo.extra) &&
      'authentication.kubernetes.io/pod-name' in request.userInfo.extra
  {{- /*
     Ways into a running pod that expose its token: exec, attach, and an ephemeral
     container, which can mount the pod's token volume.
  */}}
  - name: isPodAccess
    expression: >-
      request.resource.group == '' && request.resource.resource == 'pods' && has(request.subResource) &&
      ((request.operation == 'CONNECT' && request.subResource in ['exec', 'attach']) ||
       request.subResource == 'ephemeralcontainers')
  - name: isTokenRequest
    expression: >-
      request.resource.group == '' && request.resource.resource == 'serviceaccounts' &&
      has(request.subResource) && request.subResource == 'token'
  validations:
  - expression: >-
      request.userInfo.username != {{ $installerUser | squote }} ||
      (has(request.dryRun) && request.dryRun) || variables.fromInstallPod
    message: {{ printf "%s may write only from the install pod; acting as it otherwise is limited to reads and dry-run requests" $installer | quote }}
  {{- /* The kubelet asks for the token of the install pod as system:node:<node>. */}}
  - expression: >-
      !variables.isTokenRequest || variables.requestName != {{ $installer | squote }} ||
      request.userInfo.username.startsWith('system:node:')
    message: {{ printf "only the kubelet may request tokens for %s" $installer | quote }}
  {{- /*
     The token of the install pod carries the pod-name extra, so whoever reads it acts
     as helm. Port-forward and proxy expose no token and stay open to other users. Install
     pods are named after their Job, whose prefix ark-api sets (JOB_PREFIX in its
     marketplace_install constants).
  */}}
  - expression: "!variables.isPodAccess || !variables.requestName.startsWith('marketplace-install-')"
    message: "nobody may exec into, attach to or add ephemeral containers to a marketplace install pod"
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
  {{- /* Same shape as the installer policy binding, which ark-api checks too. */}}
  validationActions: [Deny]
  matchResources:
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: {{ $root.Release.Namespace }}
{{- end }}
