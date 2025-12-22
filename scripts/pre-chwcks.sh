#!/usr/bin/env bash
set -euo pipefail

### CONFIG ###
NS=default
WARM_SERVICE=warm-service
IMAGE=bench-python:3.11
GATEWAY_HOST=127.0.0.1
GATEWAY_PORT=8080

echo "== Knative / Argo Benchmark Prereq Check =="

### 1. kubectl connectivity ###
kubectl version --request-timeout=5s >/dev/null \
  || { echo "ERROR: kubectl not configured"; exit 1; }

### 2. kube-apiserver proxy (required by k6 script) ###
if ! curl -sf http://localhost:8001/version >/dev/null; then
  echo "Restarting kubectl proxy on :8001"
  pkill -f "kubectl proxy" || true
  nohup kubectl proxy --port=8001 >/tmp/kubectl-proxy.log 2>&1 &
  sleep 3
fi

### 3. Knative Serving CRDs ###
kubectl get crd services.serving.knative.dev >/dev/null \
  || { echo "ERROR: Knative Serving CRDs not found"; exit 1; }

### 4. Knative system pods ###
kubectl get pods -n knative-serving >/dev/null \
  || { echo "ERROR: knative-serving namespace missing"; exit 1; }

### 5. Gateway reachable (Self-Healing Fix) ###
GW_STATUS=$(curl -s -o /dev/null -L -w "%{http_code}" "http://${GATEWAY_HOST}:${GATEWAY_PORT}" || echo "000")

if [[ "$GW_STATUS" == "000" ]]; then
  echo "Gateway not found. Attempting to start port-forward to Kourier..."
  pkill -f "port-forward -n kourier-system" || true
  
  # Forwarding 8080 (local) to 80 (service)
  nohup kubectl port-forward -n kourier-system svc/kourier ${GATEWAY_PORT}:80 --address 0.0.0.0 >/tmp/kourier-pf.log 2>&1 &
  
  echo "Waiting for tunnel handshake..."
  sleep 5
  GW_STATUS=$(curl -s -o /dev/null -L -w "%{http_code}" "http://${GATEWAY_HOST}:${GATEWAY_PORT}" || echo "000")
fi

if [[ "$GW_STATUS" == "000" ]]; then
  echo "ERROR: Could not establish Knative gateway tunnel at ${GATEWAY_HOST}:${GATEWAY_PORT}"
  echo "Check logs: /tmp/kourier-pf.log"
  exit 1
else
  echo "✅ Gateway is UP (Status: $GW_STATUS)"
fi

### 6. Argo Workflows API ###
kubectl get ns argo >/dev/null || kubectl get ns argo-workflows >/dev/null \
  || { echo "ERROR: Argo namespace not found"; exit 1; }

if ! curl -sf http://localhost:2746/api/v1/info >/dev/null; then
  echo "ERROR: Argo server not reachable on :2746"
  exit 1
fi

### 7. Ensure warm-service exists ###
if ! kubectl get ksvc "${WARM_SERVICE}" -n "${NS}" >/dev/null 2>&1; then
  echo "Creating warm-service"

  kubectl apply -f - <<EOF
apiVersion: serving.knative.dev/v1
kind: Service
metadata:
  name: ${WARM_SERVICE}
  namespace: ${NS}
spec:
  template:
    metadata:
      annotations:
        autoscaling.knative.dev/minScale: "1"
    spec:
      containers:
      - image: python:3.11-alpine
        command:
        - python3
        - -c
        - |
          import os
          from http.server import BaseHTTPRequestHandler, HTTPServer
          port = int(os.environ.get("PORT", "8080"))
          class H(BaseHTTPRequestHandler):
              def do_GET(self):
                  for _ in range(50000):
                      pass
                  self.send_response(200)
                  self.end_headers()
                  self.wfile.write(b"OK")
          HTTPServer(("0.0.0.0", port), H).serve_forever()
EOF
fi

### 8. Wait for warm-service Ready with Debug ###
echo "Waiting for warm-service readiness..."
for i in $(seq 1 30); do
  READY=$(kubectl get ksvc "${WARM_SERVICE}" -n "${NS}" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || echo "Unknown")
  if [[ "$READY" == "True" ]]; then
    echo "✅ warm-service is Ready!"
    break
  fi
  
  # Print the current error message so you know WHY it's waiting
  MSG=$(kubectl get ksvc "${WARM_SERVICE}" -n "${NS}" -o jsonpath='{.status.conditions[?(@.type=="Ready")].message}' 2>/dev/null || echo "Starting...")
  echo "  Attempt $i: Status is $READY. Message: $MSG"
  
  # On attempts 5, 10, 15... show more debug info
  if [[ $((i % 5)) -eq 0 ]]; then
    echo "  Debug: Checking revisions and pods..."
    kubectl get revision -n "${NS}" -l serving.knative.dev/service="${WARM_SERVICE}" 2>/dev/null || echo "  No revisions found"
    kubectl get pods -n "${NS}" -l serving.knative.dev/service="${WARM_SERVICE}" 2>/dev/null || echo "  No pods found"
    
    # Check for image pull errors
    POD=$(kubectl get pods -n "${NS}" -l serving.knative.dev/service="${WARM_SERVICE}" -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)
    if [[ -n "$POD" ]]; then
      echo "  Pod events for $POD:"
      kubectl get events -n "${NS}" --field-selector involvedObject.name="$POD" --sort-by='.lastTimestamp' | tail -5
    fi
  fi
  
  if [[ $i -eq 30 ]]; then
    echo "ERROR: Service failed to become ready."
    kubectl describe ksvc "${WARM_SERVICE}" -n "${NS}"
    kubectl get revision -n "${NS}" -l serving.knative.dev/service="${WARM_SERVICE}"
    kubectl get pods -n "${NS}" -l serving.knative.dev/service="${WARM_SERVICE}"
    exit 1
  fi
  sleep 5
done

### 9. Pre-warm routing ###
HOST="${WARM_SERVICE}.${NS}.127.0.0.1.nip.io"
echo "Pre-warming ${HOST}"

for i in {1..5}; do
  curl -sf -H "Host: ${HOST}" "http://${GATEWAY_HOST}:${GATEWAY_PORT}" >/dev/null && break
  sleep 1
done

### 10. Verify final request ###
curl -sf -H "Host: ${HOST}" "http://${GATEWAY_HOST}:${GATEWAY_PORT}" >/dev/null \
  || { echo "ERROR: warm-service routing failed"; exit 1; }

echo "✅ All prerequisites satisfied"