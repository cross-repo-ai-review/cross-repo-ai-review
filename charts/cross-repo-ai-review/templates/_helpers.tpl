{{/* The name every object starts with. */}}
{{- define "crr.fullname" -}}
{{- .Release.Name | trunc 40 | trimSuffix "-" -}}
{{- end -}}

{{- define "crr.labels" -}}
app.kubernetes.io/name: cross-repo-ai-review
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end -}}

{{/* Labels that pick the pods of one part: include "crr.selector" (dict "ctx" . "part" "hub") */}}
{{- define "crr.selector" -}}
app.kubernetes.io/name: cross-repo-ai-review
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
app.kubernetes.io/component: {{ .part }}
{{- end -}}

{{/* repository@digest when a digest is set, else repository:tag (the chart's appVersion by default). */}}
{{- define "crr.image" -}}
{{- $repository := required (printf "%s.repository is required: no images are published yet, build one and push it where the cluster can pull it (see docs/admin/kubernetes.md)" .field) .repository -}}
{{- if .digest -}}
{{- printf "%s@%s" $repository .digest -}}
{{- else -}}
{{- printf "%s:%s" $repository (default .appVersion .tag) -}}
{{- end -}}
{{- end -}}

{{- define "crr.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "crr.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/* Settings that stop an install that cannot work, with a message that says what to set. */}}
{{- define "crr.validate" -}}
{{- $_ := required "publicUrl is required: the address people open in a browser, for example https://review.example.com" .Values.publicUrl -}}
{{- $_ := required "existingSecret is required: the name of a Secret with MONGODB_URI, REDIS_URL and SECRETS_ENCRYPTION_KEY (see docs/admin/kubernetes.md)" .Values.existingSecret -}}
{{- if and .Values.ingress.enabled (not .Values.ingress.host) -}}
{{- fail "ingress.host is required when ingress.enabled is true" -}}
{{- end -}}
{{- if and .Values.ingress.tls.enabled (not .Values.ingress.tls.secretName) -}}
{{- fail "ingress.tls.secretName is required when ingress.tls.enabled is true" -}}
{{- end -}}
{{- end -}}

{{/* The secrets every hub and worker pod gets. The admin token is the hub's alone (see hub.yaml). */}}
{{- define "crr.env" -}}
- name: NODE_ENV
  value: production
{{- range $name := list "MONGODB_URI" "REDIS_URL" "SECRETS_ENCRYPTION_KEY" }}
- name: {{ $name }}
  valueFrom:
    secretKeyRef:
      name: {{ $.Values.existingSecret }}
      key: {{ $name }}
{{- end }}
{{- end -}}

{{- define "crr.envFrom" -}}
- configMapRef:
    name: {{ include "crr.fullname" . }}
{{- end -}}
