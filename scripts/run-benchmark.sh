#!/usr/bin/env bash
set -euo pipefail

# ---------------------------------------------------------
# 1. Standardized Configuration
# ---------------------------------------------------------
BENCH_NS="benchmark-space"
ARGO_NS="argo"
IMAGE="python:3.11-alpine" 
CPU_LIMIT="250m"           
MEM_LIMIT="128Mi"          
N=10                        
OUT="results/results.csv"

# Identical Code Payload
PY_CODE="import time; s=time.time(); [None for _ in range(500000)]; e=time.time(); print(f'execution_ms={int((e-s)*1000)}')"

# ---------------------------------------------------------
# 2. Timing & Infrastructure Utilities
# ---------------------------------------------------------
now_ms() {
    perl -MTime::HiRes=time -e 'printf("%.0f\n", time * 1000)'
}

purge_node_cache() {
    echo "Forcing clean slate: Purging $IMAGE from Kind node..."
    # 'ctr' is the containerd CLI inside the Kind node
    docker exec knative-benchmark-control-plane ctr -n k8s.io images rm docker.io/library/$IMAGE >/dev/null 2>&1 || true
}

cleanup_environment() {
    local mode=$1
    echo "Cleaning up $mode environment..."
    case "$mode" in
        "serving"|"faas") 
            kubectl delete ksvc --all -n "$BENCH_NS" --ignore-not-found --grace-period=0
            ;;
        "argo") 
            kubectl delete workflows --all -n "$ARGO_NS" --ignore-not-found --grace-period=0
            ;;
    esac
    sleep 5
}

# ---------------------------------------------------------
# 3. Knative Execution Function (Serving & FaaS)
# ---------------------------------------------------------
run_knative_bench() {
    local mode=$1 # "serving" or "faas"
    echo "================================================"
    echo "Benchmarking Knative $mode"
    echo "================================================"

    for i in $(seq 1 "$N"); do
        # purge_node_cache
        local start_time=$(now_ms)
        local svc_name="bench-$mode-$i"
        local min_scale=$([[ "$mode" == "serving" ]] && echo "1" || echo "0")

        # Initiate Service Deployment
        cat <<EOF | kubectl apply -n "$BENCH_NS" -f - >/dev/null
apiVersion: serving.knative.dev/v1
kind: Service
metadata:
  name: ${svc_name}
spec:
  template:
    metadata:
      annotations:
        autoscaling.knative.dev/minScale: "${min_scale}"
    spec:
      containers:
        - image: ${IMAGE}
          ports: [{containerPort: 8080}]
          command: ["sh", "-c"]
          args:
            - |
              while true; do 
                nc -lp 8080 -e sh -c "python3 -c \"$PY_CODE\"; echo -e 'HTTP/1.1 200 OK\n\n'"; 
              done
          resources:
            requests: { cpu: "${CPU_LIMIT}", memory: "${MEM_LIMIT}" }
            limits:   { cpu: "${CPU_LIMIT}", memory: "${MEM_LIMIT}" }
EOF

        # Wait for Ready (Infrastructure overhead + Image Pull)
        kubectl wait --for=condition=Ready ksvc/"$svc_name" -n "$BENCH_NS" --timeout=180s >/dev/null
        
        # Execute Request (The final step in the initiation lifecycle)
        local host_header="${svc_name}.${BENCH_NS}.127.0.0.1.nip.io"
        curl -s -H "Host: ${host_header}" localhost:8080 > /dev/null

        local end_time=$(now_ms)
        local total_latency=$(( end_time - start_time ))
        
        echo "$mode,$i,$total_latency" >> "$OUT"
        echo "Iteration $i ($mode): Total Lifecycle = ${total_latency}ms"
        
        cleanup_environment "$mode"
    done
}

# ---------------------------------------------------------
# 4. Argo Execution Function (Single-Step Workflow)
# ---------------------------------------------------------
run_argo_bench() {
    echo "================================================"
    echo "Benchmarking Argo (Single Workflow Reuse)"
    echo "================================================"

    local start_total=$(now_ms)

    # We create ONE workflow that runs the template N times sequentially
    local wf_id
    wf_id=$(cat <<EOF | kubectl create -n "$ARGO_NS" -f - -o name
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata:
  generateName: argo-loop-reuse-
spec:
  entrypoint: main
  templates:
    - name: main
      steps:
        - - name: iteration
            template: run-python
            withSequence:
              count: "$N"
    - name: run-python
      container:
        image: $IMAGE
        command: ["sh", "-c"]
        args: ["python3 -c \"$PY_CODE\""]
        resources:
          requests: { cpu: "$CPU_LIMIT", memory: "$MEM_LIMIT" }
          limits:   { cpu: "$CPU_LIMIT", memory: "$MEM_LIMIT" }
EOF
)
    echo "Waiting for Workflow $wf_id to finish all $N iterations..."
    kubectl wait --for=condition=Completed "$wf_id" -n "$ARGO_NS" --timeout=600s > /dev/null

    local end_total=$(now_ms)
    local total_time=$(( end_total - start_total ))
    
    # Calculate an "Average" for the CSV to keep it consistent with Knative format
    local avg_per_run=$(( total_time / N ))
    for i in $(seq 1 "$N"); do
        echo "argo,$i,$avg_per_run" >> "$OUT"
    done
    
    echo "Argo Total for $N runs: ${total_time}ms (Avg: ${avg_per_run}ms)"
}

# ---------------------------------------------------------
# 5. Main Execution Loop
# ---------------------------------------------------------
mkdir -p "$(dirname "$OUT")"
echo "mode,iteration,total_ms" > "$OUT"

# Prepare Namespaces
kubectl create namespace "$BENCH_NS" --dry-run=client -o yaml | kubectl apply -f -
kubectl create namespace "$ARGO_NS" --dry-run=client -o yaml | kubectl apply -f -

# Execute 
run_knative_bench "serving"
run_knative_bench "faas"
run_argo_bench

echo "--------------------------------------------------"
echo "Benchmark Complete! Results saved to $OUT"

# Bonus: Quick stats calculation
echo "Averages (ms):"
awk -F, 'NR>1 {sum[$1]+=$3; count[$1]++} END {for (m in sum) print m ": " sum[m]/count[m]}' "$OUT"