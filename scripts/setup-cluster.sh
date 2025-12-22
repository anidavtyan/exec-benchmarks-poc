#!/usr/bin/env bash
set -euo pipefail

CLUSTER=knative-benchmark
# Fix: version should just be the tag for the URL
KN_VER="v1.12.0" 
ARGO_NS="argo"
BENCH_IMAGE="bench-python:3.11"

echo "=== Knative + Argo Benchmark Setup ==="

# 1. Kind Cluster
if kind get clusters | grep -qx "$CLUSTER"; then
  echo "Using existing cluster: $CLUSTER"
  kubectl config use-context "kind-$CLUSTER"
else
  echo "Creating kind cluster: $CLUSTER"
  kind create cluster --name "$CLUSTER"
fi

# 2. Knative Serving (Verified URLs)
echo "Installing Knative Serving ${KN_VER}"
# The download path for v1.12.0 includes 'knative-v1.12.0' in the string
kubectl apply -f https://github.com/knative/serving/releases/download/knative-${KN_VER}/serving-crds.yaml
kubectl wait --for=condition=Established crd/services.serving.knative.dev --timeout=60s

kubectl apply -f https://github.com/knative/serving/releases/download/knative-${KN_VER}/serving-core.yaml

# 3. Kourier Ingress (Verified URLs)
echo "Installing Kourier"
kubectl apply -f https://github.com/knative/net-kourier/releases/download/knative-${KN_VER}/kourier.yaml

# 4. Domain Configuration (nip.io)
kubectl patch configmap/config-domain -n knative-serving --type merge \
  -p '{"data":{"127.0.0.1.nip.io":""}}'

# 5. Argo Workflows + RBAC FIX
echo "Installing Argo Workflows"
kubectl create namespace "$ARGO_NS" --dry-run=client -o yaml | kubectl apply -f -
kubectl apply -n "$ARGO_NS" -f https://github.com/argoproj/argo-workflows/releases/latest/download/install.yaml

echo "Waiting for argo-server..."
kubectl rollout status deployment/argo-server -n "$ARGO_NS" --timeout=180s

# --- CRITICAL FIX: RBAC for workflowtaskresults ---
echo "Applying Argo RBAC Fix..."
cat <<EOF | kubectl apply -f -
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: argo-server-bench-patch
  namespace: $ARGO_NS
rules:
- apiGroups: ["argoproj.io"]
  resources: ["workflowtaskresults", "workflowtasksets"]
  verbs: ["create", "get", "list", "watch", "update", "patch", "delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: argo-server-bench-binding
  namespace: $ARGO_NS
subjects:
- kind: ServiceAccount
  name: argo-server
  namespace: $ARGO_NS
roleRef:
  kind: Role
  name: argo-server-bench-patch
  apiGroup: rbac.authorization.k8s.io
EOF

# Patch argo-server for local REST access
ARGO_IMAGE=$(kubectl get deployment argo-server -n "$ARGO_NS" -o jsonpath='{.spec.template.spec.containers[0].image}')
kubectl patch deployment argo-server -n "$ARGO_NS" --type merge -p "
{
  \"spec\": {
    \"template\": {
      \"spec\": {
        \"containers\": [{
          \"name\": \"argo-server\",
          \"image\": \"$ARGO_IMAGE\",
          \"args\": [\"server\",\"--auth-mode=server\",\"--secure=false\",\"--namespaced\"]
        }]
      }
    }
  }
}"

# 6. Benchmark Image Build & Load
echo "Building $BENCH_IMAGE"
cat <<EOF > Dockerfile.bench
FROM python:3.11-alpine
# Minimal image to keep 'kind load' fast
RUN apk add --no-cache curl
EOF
docker build -t "$BENCH_IMAGE" -f Dockerfile.bench .

echo "Loading image into kind..."
kind load docker-image "$BENCH_IMAGE" --name "$CLUSTER"

# 7. Final Stabilization
echo "Waiting for deployments to be available..."
kubectl wait deployment --all -n knative-serving --for=condition=Available --timeout=120s
kubectl wait deployment --all -n kourier-system --for=condition=Available --timeout=120s
kubectl rollout status deployment/argo-server -n "$ARGO_NS" --timeout=120s

# 8. Local API Access (with handshake check)
echo "Starting local API proxies..."
pkill -f 'kubectl port-forward' || true
pkill -f 'kubectl proxy' || true
sleep 1

nohup kubectl port-forward -n kourier-system svc/kourier 8080:80 --address 0.0.0.0 >/dev/null 2>&1 &
nohup kubectl port-forward -n "$ARGO_NS" svc/argo-server 2746:2746 --address 0.0.0.0 >/dev/null 2>&1 &
nohup kubectl proxy --port=8001 >/dev/null 2>&1 &

# Wait for ports to be open
for port in 8080 2746 8001; do
  until nc -z 127.0.0.1 $port; do echo "Waiting for port $port..."; sleep 1; done
done



echo "=== SETUP COMPLETE ==="
echo "✅ Gateway: http://localhost:8080"
echo "✅ Argo API: http://localhost:2746 (Insecure Mode)"
echo "✅ K8s API: http://localhost:8001"