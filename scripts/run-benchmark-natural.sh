#!/usr/bin/env bash
set -euo pipefail

# ---------------------------------------------------------
# 1. Configuration
# ---------------------------------------------------------
BENCH_NS="benchmark-space"
ARGO_NS="argo"
IMAGE="python:3.11-alpine" 
CPU_LIMIT="250m"           
MEM_LIMIT="128Mi"          
N=10                        
OUT="results/natural_patterns.csv"

PY_CODE="import time; s=time.time(); [None for _ in range(500000)]; e=time.time(); print(f'execution_ms={int((e-s)*1000)}')"

now_ms() { perl -MTime::HiRes=time -e 'printf("%.0f\n", time * 1000)'; }


# ---------------------------------------------------------
# 3. Serving (Warm Path)
# ---------------------------------------------------------
run_serving_natural() {
    echo "=== Benchmarking Serving (Warm) ==="
    local svc_name="natural-serving"
    
    cat <<EOF | kubectl apply -n "$BENCH_NS" -f - >/dev/null
apiVersion: serving.knative.dev/v1
kind: Service
metadata:
  name: ${svc_name}
spec:
  template:
    metadata:
      annotations:
        autoscaling.knative.dev/minScale: "1"
    spec:
      containers:
        - image: ${IMAGE}
          ports: [{containerPort: 8080}]
          command: ["sh", "-c"]
          args: ["while true; do nc -lp 8080 -e sh -c \"python3 -c '$PY_CODE'; echo -e 'HTTP/1.1 200 OK\n\n'\"; done"]
          resources:
            requests: { cpu: "${CPU_LIMIT}", memory: "${MEM_LIMIT}" }
EOF

    kubectl wait --for=condition=Ready ksvc/"$svc_name" -n "$BENCH_NS" --timeout=120s >/dev/null
    local host_header="${svc_name}.${BENCH_NS}.127.0.0.1.nip.io"

    for i in $(seq 1 "$N"); do
        local start=$(now_ms)
        curl -s -H "Host: ${host_header}" localhost:8080 > /dev/null
        echo "serving,$i,$(( $(now_ms) - start ))" >> "$OUT"
        echo "Serving Iteration $i: $(( $(now_ms) - start ))ms"
    done
}

# ---------------------------------------------------------
# 4. FaaS (Cold Start Path - Fixed CrashLoop)
# ---------------------------------------------------------
run_faas_natural() {
    echo "=== Benchmarking FaaS (Cold Starts) ==="
    local svc_name="natural-faas"

    cat <<EOF | kubectl apply -n "$BENCH_NS" -f - >/dev/null
apiVersion: serving.knative.dev/v1
kind: Service
metadata:
  name: ${svc_name}
spec:
  template:
    metadata:
      annotations:
        autoscaling.knative.dev/minScale: "0"
        autoscaling.knative.dev/scale-to-zero-grace-period: "0s"
    spec:
      containers:
        - image: ${IMAGE}
          ports: [{containerPort: 8080}]
          command: ["sh", "-c"]
          # The 'sleep 2' prevents the CrashLoopBackOff by not exiting instantly
          args: ["nc -lp 8080 -e sh -c \"python3 -c '$PY_CODE'; echo -e 'HTTP/1.1 200 OK\n\n'\"; sleep 2"]
          resources:
            requests: { cpu: "${CPU_LIMIT}", memory: "${MEM_LIMIT}" }
EOF

    local host_header="${svc_name}.${BENCH_NS}.127.0.0.1.nip.io"

    for i in $(seq 1 "$N"); do
        # Clean shutdown of existing pods to trigger a FRESH cold start
        kubectl delete pod -n "$BENCH_NS" -l serving.knative.dev/service=$svc_name --ignore-not-found --grace-period=0 >/dev/null 2>&1
        
        # Wait until pods are truly gone
        while kubectl get pods -n "$BENCH_NS" -l serving.knative.dev/service=$svc_name | grep -q "Running"; do sleep 1; done

        local start=$(now_ms)
        curl -s -H "Host: ${host_header}" localhost:8080 > /dev/null
        local diff=$(( $(now_ms) - start ))
        echo "faas,$i,$diff" >> "$OUT"
        echo "FaaS Iteration $i: ${diff}ms"
    done
}

# ---------------------------------------------------------
# 5. Argo Workflow (Job Path)
# ---------------------------------------------------------
run_workflow_natural() {
    echo "=== Benchmarking Argo (Independent Jobs) ==="
    for i in $(seq 1 "$N"); do
        local start=$(now_ms)
        local wf_id
        wf_id=$(cat <<EOF | kubectl create -n "$ARGO_NS" -f - -o name | tail -n 1
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata:
  generateName: natural-job-
spec:
  entrypoint: run
  templates:
    - name: run
      container:
        image: $IMAGE
        command: ["sh", "-c"]
        args: ["python3 -c \"$PY_CODE\""]
        resources:
          requests: { cpu: "$CPU_LIMIT", memory: "$MEM_LIMIT" }
EOF
)
        kubectl wait --for=condition=Completed "$wf_id" -n "$ARGO_NS" --timeout=300s > /dev/null
        local diff=$(( $(now_ms) - start ))
        echo "workflow,$i,$diff" >> "$OUT"
        echo "Argo Iteration $i: ${diff}ms"
    done
}

# ---------------------------------------------------------
# Execution
# ---------------------------------------------------------
echo "mode,iteration,total_ms" > "$OUT"
run_serving_natural
run_faas_natural
run_workflow_natural

echo "--------------------------------------------------"
awk -F, 'NR>1 {sum[$1]+=$3; count[$1]++} END {for (m in sum) print m " Avg: " (sum[m]/count[m]) "ms"}' "$OUT"