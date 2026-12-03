#!/bin/sh
# Checks the Helm chart without a cluster: `helm lint`, `helm template` with every part on, and a
# strict validation of what it renders against the Kubernetes schemas. It runs the tools from their
# images, so it needs Docker and nothing else. Run it after any change to charts/.
set -eu
cd "$(dirname "$0")/.."
chart=charts/cross-repo-ai-review
helm() { docker run --rm -v "$PWD/charts:/c:ro" alpine/helm:3.16.2 "$@"; }
helm lint /c/cross-repo-ai-review -f /c/cross-repo-ai-review/ci/test-values.yaml
rendered=$(mktemp)
trap 'rm -f "$rendered"' EXIT
helm template crr /c/cross-repo-ai-review -f /c/cross-repo-ai-review/ci/test-values.yaml > "$rendered"
docker run --rm -v "$rendered:/r.yaml:ro" ghcr.io/yannh/kubeconform:latest -strict -summary /r.yaml
# A chart that renders with nothing set would install something that cannot work.
if helm template crr /c/cross-repo-ai-review >/dev/null 2>&1; then
  echo "the chart renders without its required values" >&2
  exit 1
fi
echo "chart ok: $chart"
