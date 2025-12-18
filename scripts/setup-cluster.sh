#!/usr/bin/env bash
set -e

CLUSTER=knative-benchmark
KNATIVE_VERSION="knative-v1.20.0"

kind create cluster --name $CLUSTER || true

echo "Installing Knative Serving"

kubectl apply -f https://github.com/knative/serving/releases/download/${KNATIVE_VERSION}/serving-crds.yaml
kubectl apply -f https://github.com/knative/serving/releases/download/${KNATIVE_VERSION}/serving-core.yaml

echo "Waiting for Knative Serving..."
kubectl wait deployment --all \
  --for=condition=Available \
  -n knative-serving \
  --timeout=300s

echo

echo "Installing Kourier"
kubectl apply -f https://github.com/knative/net-kourier/releases/download/${KNATIVE_VERSION}/kourier.yaml

kubectl patch configmap/config-network \
  -n knative-serving \
  --type merge \
  -p '{"data":{"ingress-class":"kourier.ingress.networking.knative.dev"}}'

echo "Waiting for Kourier..."
kubectl wait deployment --all \
  --for=condition=Available \
  -n kourier-system \
  --timeout=300s
echo

echo "Configuring Knative domain..."
kubectl patch configmap/config-domain \
  -n knative-serving \
  --type merge \
  -p '{"data":{"127.0.0.1.nip.io":""}}'

echo "Installing Argo Workflows"
kubectl create namespace argo || true
kubectl apply -n argo -f https://github.com/argoproj/argo-workflows/releases/latest/download/install.yaml

echo "Starting Port Forwarding to Kourier Gateway..."
pkill -f "kubectl port-forward -n kourier-system svc/kourier" || true
nohup kubectl port-forward -n kourier-system svc/kourier 8080:80 > /dev/null 2>&1 &
echo "Port forwarding started on localhost:8080"

echo "Cluster ready"
