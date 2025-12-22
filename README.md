# Execution Benchmarks POC

Benchmarking execution latency of different workload types on Kubernetes using [k6](https://k6.io/).

## Scenarios

| Scenario | Description | Metrics |
|----------|-------------|---------|
| **Knative Warm** | Pre-warmed service with `minScale=1` | `knative_warm_request_ms` |
| **Knative Cold** | Scale-to-zero service, cold start on demand | `knative_cold_start_ms` |
| **Argo Workflows** | Single-step container workflow | `argo_lifecycle_ms`, `argo_submit_ms`, `argo_poll_count` |

## Prerequisites

- **macOS** (scripts optimized for macOS)
- **Docker Desktop** or **Kind**
- **kubectl**, **k6** binaries

## Quick Start

### 1. Setup Cluster

```bash
./scripts/setup-cluster.sh
```

This creates a Kind cluster with:
- Knative Serving + Kourier ingress
- Argo Workflows
- `bench-python:3.11` image pre-loaded

### 2. Pre-flight Checks

```bash
./scripts/pre-chwcks.sh
```

Starts required port-forwards:
- `8001` - Kubernetes API proxy
- `8080` - Kourier gateway
- `2746` - Argo server

### 3. Run Benchmarks

```bash
./k6 run ./scripts/benchmark.js
```

## Benchmark Configuration

Edit `scripts/benchmark.js` to customize:

```javascript
export const options = {
  scenarios: {
    argo_test: {
      iterations: 20,      // Number of workflow runs
      startTime: '0s',     // When to start
    },
    knative_cold: {
      iterations: 20,
      startTime: '90s',    // Start after Argo completes
    },
    knative_warm: {
      iterations: 20,
      startTime: '180s',
    },
  },
};
```

## Output

Results are written to `summary.csv`:

```csv
Metric,Avg,Min,Med,Max,P(90),P(95)
knative_warm_request_ms,50.12,45.00,49.50,62.00,58.00,60.00
knative_cold_start_ms,8500.00,7200.00,8400.00,12000.00,10500.00,11200.00
argo_lifecycle_ms,25000.00,22000.00,24500.00,32000.00,29000.00,30500.00
```

## Features

- **Pre-flight validation**: Checks all endpoints before running
- **Robust polling**: Handles HTTP errors, retries, adaptive backoff
- **Resource cleanup**: Deletes workflows and services after each iteration
- **Observability**: Tracks submission time, poll counts, phase transitions

## Cleanup

```bash
# Delete completed Argo pods
kubectl delete pods -n default --field-selector=status.phase==Succeeded

# Delete stuck Knative services
kubectl get ksvc -n default | grep kn-cold | awk '{print $1}' | xargs kubectl delete ksvc -n default
```
