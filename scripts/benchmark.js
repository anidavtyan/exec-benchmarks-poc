import http from 'k6/http';
import { sleep, fail } from 'k6';
import { Trend, Counter } from 'k6/metrics';

/* ================= METRICS ================= */
const argoTrend = new Trend('argo_lifecycle_ms');
const argoSubmitTrend = new Trend('argo_submit_ms');
const argoPollCountTrend = new Trend('argo_poll_count');
const argoPhaseChanges = new Counter('argo_phase_changes');
const knativeColdTrend = new Trend('knative_cold_start_ms');
const knativeWarmTrend = new Trend('knative_warm_request_ms');

/* ================= CONSTANTS ================= */
const BENCH_NS = 'default';
const IMAGE = 'bench-python:3.11';
const GATEWAY = 'http://127.0.0.1:8080';
const K8S_API = `http://localhost:8001/apis/serving.knative.dev/v1/namespaces/${BENCH_NS}/services`;
const ARGO_API = `http://localhost:2746/api/v1/workflows/${BENCH_NS}`;

const params = {
  headers: { 'Content-Type': 'application/json' },
  timeout: '300s',
};

/* ================= KNATIVE CONTAINER =================
   - MUST listen on $PORT
   - Work runs per request
======================================================= */
const KNATIVE_CMD = [
  'python3',
  '-c',
  `
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

port = int(os.environ.get("PORT", 8080))

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        for _ in range(50000):
            pass
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"OK")

HTTPServer(("0.0.0.0", port), H).serve_forever()
`,
];

/* ================= SCENARIOS ================= */
export const options = {
  scenarios: {
    argo_test: {
      executor: 'shared-iterations',
      iterations: 2,
      vus: 1,
      exec: 'runArgo',
      startTime: '0s',
    },
    knative_cold: {
      executor: 'shared-iterations',
      iterations: 2,
      vus: 1,
      exec: 'runKnativeCold',
      startTime: '90s',
    },
    knative_warm: {
      executor: 'shared-iterations',
      iterations: 2,
      vus: 1,
      exec: 'runKnativeWarm',
      startTime: '180s',
    },
  },
};

/* ================= HELPERS ================= */
function waitForKnativeReady(name) {
  const deadline = Date.now() + 300000;
  let lastStatus = 'Unknown';
  let consecutiveErrors = 0;
  const maxConsecutiveErrors = 5;

  while (Date.now() < deadline) {
    const res = http.get(`${K8S_API}/${name}`);
    
    // Handle HTTP errors gracefully
    if (res.status === 404) {
      // Service not yet registered - expected briefly after creation
      consecutiveErrors++;
      if (consecutiveErrors >= maxConsecutiveErrors) {
        console.warn(`[Knative] Service ${name} not found after ${consecutiveErrors} attempts`);
      }
      sleep(1);
      continue;
    }
    
    if (res.status >= 400) {
      consecutiveErrors++;
      console.warn(`[Knative] HTTP ${res.status} checking ${name} (attempt ${consecutiveErrors})`);
      if (consecutiveErrors >= maxConsecutiveErrors * 2) {
        fail(`Knative service ${name} check failed repeatedly: HTTP ${res.status}`);
      }
      sleep(1);
      continue;
    }
    
    // Reset error counter on successful response
    consecutiveErrors = 0;
    
    // Safely parse JSON
    let data;
    try {
      data = res.json();
    } catch (e) {
      console.warn(`[Knative] Failed to parse response for ${name}`);
      sleep(1);
      continue;
    }
    
    const conditions = data?.status?.conditions || [];
    const ready = conditions.find(c => c.type === 'Ready');
    const currentStatus = ready?.status || 'Unknown';
    
    // Log status transitions
    if (currentStatus !== lastStatus) {
      console.log(`[Knative] ${name}: Ready=${lastStatus} -> ${currentStatus}`);
      lastStatus = currentStatus;
    }
    
    if (ready?.status === 'True') {
      return;
    }
    
    // Check for permanent failure conditions
    if (ready?.status === 'False' && ready?.reason === 'RevisionFailed') {
      fail(`Knative service ${name} revision failed: ${ready?.message}`);
    }
    
    sleep(1);
  }
  fail(`Knative service ${name} never became Ready (last status: ${lastStatus})`);
}

function hitService(host) {
  return http.get(GATEWAY, { headers: { Host: host } });
}

/* ================= ARGO CLEANUP (step 3) ================= */
function cleanupArgoWorkflow(name) {
  try {
    const res = http.del(`${ARGO_API}/${name}`, null, { timeout: '30s' });
    if (res.status < 400 || res.status === 404) {
      console.log(`[Argo] Cleaned up workflow ${name}`);
    } else {
      console.warn(`[Argo] Cleanup failed for ${name}: HTTP ${res.status}`);
    }
  } catch (e) {
    console.warn(`[Argo] Cleanup exception for ${name}: ${e}`);
  }
}

/* ================= SETUP VALIDATION (step 5) ================= */
export function setup() {
  console.log('=== Pre-flight checks ===');
  
  const endpoints = [
    { name: 'Argo API', url: 'http://localhost:2746/api/v1/info' },
    { name: 'K8s API', url: 'http://localhost:8001/version' },
  ];
  
  const failures = [];
  
  for (const ep of endpoints) {
    const res = http.get(ep.url, { timeout: '10s' });
    if (res.status >= 400) {
      failures.push(`${ep.name}: HTTP ${res.status}`);
      console.error(`[Setup] ❌ ${ep.name} not reachable: HTTP ${res.status}`);
    } else {
      console.log(`[Setup] ✓ ${ep.name} OK`);
    }
  }
  
  // Gateway check: 404 is OK (means gateway is running but no default route)
  // Only fail on connection errors (status 0) or 5xx
  const gwRes = http.get(GATEWAY, { timeout: '10s' });
  if (gwRes.status === 0) {
    failures.push('Gateway: Connection refused');
    console.error('[Setup] ❌ Gateway not reachable: Connection refused');
  } else if (gwRes.status >= 500) {
    failures.push(`Gateway: HTTP ${gwRes.status}`);
    console.error(`[Setup] ❌ Gateway error: HTTP ${gwRes.status}`);
  } else {
    // 404 is expected without a Host header
    console.log(`[Setup] ✓ Gateway OK (HTTP ${gwRes.status})`);
  }
  
  // Verify warm-service exists for knative_warm scenario
  const warmRes = http.get(`${K8S_API}/warm-service`, { timeout: '10s' });
  if (warmRes.status === 404) {
    console.warn('[Setup] ⚠ warm-service not found - knative_warm scenario will fail');
  } else if (warmRes.status >= 400) {
    console.warn(`[Setup] ⚠ warm-service check failed: HTTP ${warmRes.status}`);
  } else {
    console.log('[Setup] ✓ warm-service exists');
  }
  
  if (failures.length > 0) {
    fail(`Pre-flight checks failed: ${failures.join(', ')}`);
  }
  
  console.log('=== Pre-flight checks passed ===');
  return { startTime: Date.now() };
}

export function teardown(data) {
  const duration = Date.now() - data.startTime;
  console.log(`=== Benchmark completed in ${(duration / 1000 / 60).toFixed(2)} minutes ===`);
}

export function handleSummary(data) {
  const m = data.metrics;
  
  // Define which metrics and sub-values you want
  const csvHeaders = 'Metric,Avg,Min,Med,Max,P(90),P(95)\n';
  
  // Helper to format a metric row (handles missing metrics gracefully)
  const row = (name, metric) => {
    if (!metric?.values) {
      return `${name},N/A,N/A,N/A,N/A,N/A,N/A\n`;
    }
    const v = metric.values;
    return `${name},${v.avg.toFixed(2)},${v.min.toFixed(2)},${v.med.toFixed(2)},${v.max.toFixed(2)},${v['p(90)'].toFixed(2)},${v['p(95)'].toFixed(2)}\n`;
  };
  
  const csvContent = csvHeaders +
    row('knative_warm_request_ms', m.knative_warm_request_ms) +
    row('knative_cold_start_ms', m.knative_cold_start_ms) +
    row('argo_lifecycle_ms', m.argo_lifecycle_ms) +
    row('argo_submit_ms', m.argo_submit_ms) +
    row('argo_poll_count', m.argo_poll_count);
  
  return {
    'summary.csv': csvContent,
    'stdout': JSON.stringify(data, null, 2),
  };
}

/* ================= ARGO ================= */
export function runArgo() {
  const name = `argo-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const start = Date.now();
  let pollCount = 0;
  let lastPhase = 'Unknown';

  const payload = JSON.stringify({
    workflow: {
      metadata: { 
        name: name,
        namespace: BENCH_NS
      },
      spec: {
        entrypoint: 'm',
        serviceAccountName: 'default', 
        templates: [
          {
            name: 'm',
            container: {
              image: IMAGE,
              command: ['python3', '-c', 'for _ in range(50000): pass'],
              imagePullPolicy: 'IfNotPresent' 
            },
          },
        ],
      },
    },
  });

  // Submit workflow
  const res = http.post(ARGO_API, payload, params);
  const submitTime = Date.now() - start;
  argoSubmitTrend.add(submitTime);
  
  if (res.status >= 400) {
    console.error(`[Argo] Submission Failed: ${res.status} - ${res.body}`);
    fail(`Argo submission error`);
  }
  console.log(`[Argo] Workflow ${name} submitted in ${submitTime}ms`);

  // Brief delay to allow workflow registration
  sleep(0.5);

  // Polling for completion with improved error handling
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    pollCount++;
    const pollRes = http.get(`${ARGO_API}/${name}`);
    
    // Handle HTTP errors
    if (pollRes.status === 404) {
      // Workflow not yet registered - expected briefly after submission
      if (pollCount < 10) {
        sleep(0.5);
        continue;
      }
      cleanupArgoWorkflow(name);
      fail(`[Argo] Workflow ${name} not found after ${pollCount} poll attempts`);
    }
    
    if (pollRes.status >= 400) {
      console.warn(`[Argo] Poll attempt ${pollCount}: HTTP ${pollRes.status}`);
      sleep(1);
      continue;
    }
    
    // Safely parse JSON
    let workflow;
    try {
      workflow = pollRes.json();
    } catch (e) {
      console.warn(`[Argo] Failed to parse poll response for ${name}`);
      sleep(1);
      continue;
    }
    
    const phase = workflow?.status?.phase;
    
    // Track phase transitions (step 6)
    if (phase && phase !== lastPhase) {
      console.log(`[Argo] ${name}: ${lastPhase} -> ${phase}`);
      argoPhaseChanges.add(1);
      lastPhase = phase;
    }

    switch (phase) {
      case 'Succeeded':
        const duration = Date.now() - start;
        argoTrend.add(duration);
        argoPollCountTrend.add(pollCount);
        console.log(`[Argo] Workflow ${name} Succeeded in ${duration}ms (${pollCount} polls)`);
        cleanupArgoWorkflow(name);
        return;
      
      case 'Failed':
      case 'Error':
        const message = workflow?.status?.message || 'Unknown error';
        console.error(`[Argo] Workflow ${name} failed: ${message}`);
        cleanupArgoWorkflow(name);
        fail(`Argo workflow ${name} failed: ${message}`);
        break;
      
      case 'Running':
      case 'Pending':
        // Expected states - continue polling
        break;
      
      default:
        if (phase) {
          console.warn(`[Argo] Unexpected phase for ${name}: ${phase}`);
        }
    }

    // Adaptive backoff: start at 1s, increase to max 3s over time
    const backoff = Math.min(1 + Math.floor(pollCount / 20), 3);
    sleep(backoff);
  }

  // Timeout - cleanup and fail
  argoPollCountTrend.add(pollCount);
  cleanupArgoWorkflow(name);
  fail(`Argo workflow ${name} timed out after 5 minutes (last phase: ${lastPhase}, polls: ${pollCount})`);
}

/* ================= KNATIVE COLD ================= */
export function runKnativeCold() {
  const name = `kn-cold-${Math.random().toString(36).slice(2)}`;
  const host = `${name}.${BENCH_NS}.127.0.0.1.nip.io`;
  const start = Date.now();

  http.post(
    K8S_API,
    JSON.stringify({
      apiVersion: 'serving.knative.dev/v1',
      kind: 'Service',
      metadata: { name },
      spec: {
        template: {
          spec: {
            containers: [
              {
                image: IMAGE,
                imagePullPolicy: 'IfNotPresent', 
                ports: [{ containerPort: 8080 }],
                command: KNATIVE_CMD,
              },
            ],
          },
        },
      },
    }),
    params
  );

  // Wait for route + revision
  waitForKnativeReady(name);

  // First successful request == cold start complete
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    const res = hitService(host);
    if (res.status === 200) {
      knativeColdTrend.add(Date.now() - start);
      console.log(`[Kn Cold] Workflow ${name} Succeeded in ${Date.now() - start}ms`);
      break;
    }
    sleep(0.5);
  }

  // Cleanup: delete service and wait for it to be gone
  cleanupKnativeService(name);
}

/* ================= KNATIVE CLEANUP ================= */
function cleanupKnativeService(name) {
  const delRes = http.del(`${K8S_API}/${name}`, null, params);
  if (delRes.status >= 400 && delRes.status !== 404) {
    console.warn(`[Knative] Delete failed for ${name}: HTTP ${delRes.status}`);
    return;
  }
  
  // Wait for service to be fully deleted before next iteration
  const deadline = Date.now() + 60000; // 60s timeout for cleanup
  while (Date.now() < deadline) {
    const checkRes = http.get(`${K8S_API}/${name}`);
    if (checkRes.status === 404) {
      console.log(`[Knative] Cleaned up ${name}`);
      return;
    }
    sleep(1);
  }
  console.warn(`[Knative] Cleanup timeout for ${name} - continuing anyway`);
}

/* ================= KNATIVE WARM ================= */
export function runKnativeWarm() {
  const name = 'warm-service';
  const host = `${name}.${BENCH_NS}.127.0.0.1.nip.io`;

  // Warm service must already exist with minScale=1
  const start = Date.now();
  const res = hitService(host);

  if (res.status !== 200) {
    fail(`Warm request failed: ${res.status}`);
  }
 console.log(`[Kn Warm] Workflow ${name} Succeeded in ${Date.now() - start}ms`);
  knativeWarmTrend.add(Date.now() - start);
}
