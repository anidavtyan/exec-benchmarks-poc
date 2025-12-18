# Execution Benchmarks POC

This repository contains a Proof of Concept (POC) for benchmarking the execution latency of different workload types on Kubernetes:
1.  **Knative Serving (Warm)**: A pre-warmed service that is always running.
2.  **Knative FaaS (Cold)**: A scale-to-zero service that starts on demand.
3.  **Argo Workflows**: A single-step workflow execution.

## Prerequisites

*   **macOS** (The scripts are optimized for macOS, specifically using `python3` for timing).
*   **Docker Desktop** (with Kubernetes enabled).
*   **Homebrew** installed.

## Setup

1.  **Install Tools**:
    ```bash
    brew install kubectl knative/client/kn argoproj/tap/argo
    ```

2.  **Setup Cluster**:
    Run the setup script to install Knative Serving, Kourier (Ingress), and Argo Workflows on your local cluster.
    ```bash
    ./scripts/setup-cluster.sh
    ```
    *Note: This script will start a background `kubectl port-forward` process to expose the Kourier Ingress Gateway on port 8080.*

## Running Benchmarks

The benchmark script automatically generates the necessary manifests (ensuring the same image and command are used across all platforms) and runs the tests.

### Default Benchmark
Runs all 3 modes (Serving, FaaS, Argo) using a default Python workload.
```bash
./scripts/run-benchmark.sh