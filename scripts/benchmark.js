import http from 'k6/http';
import { sleep, fail } from 'k6';
import { Trend, Counter } from 'k6/metrics';

/* ================= METRICS ================= */
const argoTrend = new Trend('argo_lifecycle_ms');
const argoSubmitTrend = new Trend('argo_submit_ms');
const argoPollCountTrend = new Trend('argo_poll_count');
const argoPhaseChanges = new Counter('argo_phase_changes');
const argoPendingTrend = new Trend('argo_pending_ms');
const argoRunningTrend = new Trend('argo_running_ms');
const argoSchedulingTrend = new Trend('argo_scheduling_ms');
const knativeColdTrend = new Trend('knative_cold_start_ms');
const knativeWarmTrend = new Trend('knative_warm_request_ms');
const knativeFaasColdTrend = new Trend('knative_faas_cold_ms');
const knativeFaasWarmTrend = new Trend('knative_faas_warm_ms');
const knativeFaasExecTrend = new Trend('knative_faas_exec_ms');

/* ================= CONSTANTS ================= */
const BENCH_NS = 'default';
const IMAGE = 'bench-python:3.11';
const GATEWAY = 'http://127.0.0.1:8080';
const K8S_API = `http://localhost:8001/apis/serving.knative.dev/v1/namespaces/${BENCH_NS}/services`;
const ARGO_API = `http://localhost:2746/api/v1/workflows/${BENCH_NS}`;
const POD_API = `http://localhost:8001/api/v1/namespaces/${BENCH_NS}/pods`;

const params = {
  headers: { 'Content-Type': 'application/json' },
  timeout: '300s',
};

// ...existing code for KNATIVE_CMD, options, helpers...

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

/* ================= KNATIVE FAAS FUNCTION =================
   True FaaS pattern:
   - Stateless function execution
   - Event-driven request/response
   - Scale to zero between invocations
   - Returns execution time in response
======================================================= */
const KNATIVE_FAAS_CMD = [
  'python3',
  '-c',
  `
import os
import json
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

port = int(os.environ.get("PORT", 8080))

class FunctionHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        # Read input event
        content_length = int(self.headers.get('Content-Length', 0))
        event = self.rfile.read(content_length).decode('utf-8') if content_length > 0 else '{}'
        
        # Execute function logic
        start = time.time()
        try:
            data = json.loads(event) if event else {}
            iterations = data.get('iterations', 50000)
            
            # Simulate compute work
            result = 0
            for i in range(iterations):
                result += i * i
            
            exec_time = (time.time() - start) * 1000
            
            response = json.dumps({
                'status': 'success',
                'result': result,
                'exec_ms': round(exec_time, 2),
                'iterations': iterations
            })
            
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(response.encode())
        except Exception as e:
            self.send_response(500)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps({'error': str(e)}).encode())
    
    def do_GET(self):
        # Health check endpoint
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'OK')
    
    def log_message(self, format, *args):
        pass  # Suppress logging for cleaner output

HTTPServer(("0.0.0.0", port), FunctionHandler).serve_forever()
`,
];

/* ================= SCENARIOS ================= */
export const options = {
  scenarios: {
    // argo_test: {
    //   executor: 'shared-iterations',
    //   iterations: 4,
    //   vus: 1,
    //   exec: 'runArgo',
    //   startTime: '0s',
    // },
    // knative_faas_cold: {
    //   executor: 'shared-iterations',
    //   iterations: 4,
    //   vus: 1,
    //   exec: 'runKnativeFaasCold',
    //   startTime: '0s',
    // },
    knative_faas_warm: {
      executor: 'shared-iterations',
      iterations: 10,
      vus: 2,
      exec: 'runKnativeFaasWarm',
      startTime: '0s',
    },
    // knative_cold: {
    //   executor: 'shared-iterations',
    //   iterations: 2,
    //   vus: 1,
    //   exec: 'runKnativeCold',
    //   startTime: '60s',
    // },
    // knative_warm: {
    //   executor: 'shared-iterations',
    //   iterations: 2,
    //   vus: 1,
    //   exec: 'runKnativeWarm',
    //   startTime: '100s',
    // },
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
    
    if (res.status === 404) {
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
    
    consecutiveErrors = 0;
    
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
    
    if (currentStatus !== lastStatus) {
      console.log(`[Knative] ${name}: Ready=${lastStatus} -> ${currentStatus}`);
      lastStatus = currentStatus;
    }
    
    if (ready?.status === 'True') {
      return;
    }
    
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

/* ================= ARGO CLEANUP ================= */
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

/* ================= SETUP VALIDATION ================= */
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
  
  const gwRes = http.get(GATEWAY, { timeout: '10s' });
  if (gwRes.status === 0) {
    failures.push('Gateway: Connection refused');
    console.error('[Setup] ❌ Gateway not reachable: Connection refused');
  } else if (gwRes.status >= 500) {
    failures.push(`Gateway: HTTP ${gwRes.status}`);
    console.error(`[Setup] ❌ Gateway error: HTTP ${gwRes.status}`);
  } else {
    console.log(`[Setup] ✓ Gateway OK (HTTP ${gwRes.status})`);
  }
  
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
  
  const csvHeaders = 'Metric,Avg,Min,Med,Max,P(90),P(95)\n';
  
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
    row('knative_faas_cold_ms', m.knative_faas_cold_ms) +
    row('knative_faas_warm_ms', m.knative_faas_warm_ms) +
    row('knative_faas_exec_ms', m.knative_faas_exec_ms) +
    row('argo_lifecycle_ms', m.argo_lifecycle_ms) +
    row('argo_submit_ms', m.argo_submit_ms) +
    row('argo_scheduling_ms', m.argo_scheduling_ms) +
    row('argo_pending_ms', m.argo_pending_ms) +
    row('argo_running_ms', m.argo_running_ms) +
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
  let lastContainerState = 'Unknown';
  
  // Timing breakdowns
  const timings = {
    submitEnd: 0,
    podCreated: 0,
    podScheduled: 0,
    containerStarted: 0,
    containerFinished: 0,
    podSucceeded: 0,
  };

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
              // imagePullPolicy: 'IfNotPresent' 
              imagePullPolicy: 'Never' 
            },
          },
        ],
      },
    },
  });

  // Submit workflow
  const res = http.post(ARGO_API, payload, params);
  timings.submitEnd = Date.now();
  const submitTime = timings.submitEnd - start;
  argoSubmitTrend.add(submitTime);
  
  if (res.status >= 400) {
    console.error(`[Argo] Submission Failed: ${res.status} - ${res.body}`);
    fail(`Argo submission error`);
  }
  console.log(`[Argo] ⏱ T+${submitTime}ms: Workflow ${name} submitted`);

  sleep(0.2);

  // Poll POD status with detailed timing
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    pollCount++;
    const elapsed = Date.now() - start;
    
    const podRes = http.get(`${POD_API}?labelSelector=workflows.argoproj.io/workflow=${name}`);
    if (podRes.status === 200) {
      let pods;
      try {
        pods = podRes.json();
      } catch (e) {
        sleep(0.3);
        continue;
      }
      
      const pod = pods?.items?.[0];
      
      if (!pod) {
        // Pod not yet created
        if (pollCount % 5 === 0) {
          console.log(`[Argo] ⏱ T+${elapsed}ms: Waiting for pod creation... (poll ${pollCount})`);
        }
        sleep(0.3);
        continue;
      }
      
      // Pod exists - track creation time
      if (!timings.podCreated) {
        timings.podCreated = Date.now();
        console.log(`[Argo] ⏱ T+${elapsed}ms: Pod created (${timings.podCreated - timings.submitEnd}ms after submit)`);
      }
      
      const podPhase = pod?.status?.phase;
      const conditions = pod?.status?.conditions || [];
      const containerStatuses = pod?.status?.containerStatuses || [];
      const mainContainer = containerStatuses.find(c => c.name === 'main') || containerStatuses[0];
      
      // Check scheduling
      const scheduledCondition = conditions.find(c => c.type === 'PodScheduled');
      if (scheduledCondition?.status === 'True' && !timings.podScheduled) {
        timings.podScheduled = Date.now();
        const scheduleTime = timings.podScheduled - timings.podCreated;
        argoSchedulingTrend.add(scheduleTime);
        console.log(`[Argo] ⏱ T+${elapsed}ms: Pod scheduled (${scheduleTime}ms scheduling)`);
      }
      
      // Check container state transitions
      if (mainContainer) {
        const state = mainContainer.state || {};
        let currentState = 'Unknown';
        
        if (state.waiting) {
          currentState = `Waiting:${state.waiting.reason || 'Unknown'}`;
        } else if (state.running) {
          currentState = 'Running';
          if (!timings.containerStarted) {
            timings.containerStarted = Date.now();
            const startupTime = timings.containerStarted - (timings.podScheduled || timings.podCreated);
            console.log(`[Argo] ⏱ T+${elapsed}ms: Container started (${startupTime}ms startup)`);
          }
        } else if (state.terminated) {
          currentState = `Terminated:${state.terminated.reason || 'Unknown'}`;
          if (!timings.containerFinished) {
            timings.containerFinished = Date.now();
            const runTime = timings.containerFinished - (timings.containerStarted || timings.podScheduled || start);
            console.log(`[Argo] ⏱ T+${elapsed}ms: Container finished (${runTime}ms execution, exit code: ${state.terminated.exitCode})`);
          }
        }
        
        if (currentState !== lastContainerState) {
          console.log(`[Argo] ⏱ T+${elapsed}ms: Container ${lastContainerState} -> ${currentState}`);
          lastContainerState = currentState;
        }
      }
      
      // Check pod phase transitions
      if (podPhase && podPhase !== lastPhase) {
        console.log(`[Argo] ⏱ T+${elapsed}ms: Pod phase ${lastPhase} -> ${podPhase}`);
        argoPhaseChanges.add(1);
        lastPhase = podPhase;
      }
      
      if (podPhase === 'Succeeded') {
        timings.podSucceeded = Date.now();
        const duration = timings.podSucceeded - start;
        
        // Calculate phase breakdowns
        const schedulingMs = timings.podScheduled ? timings.podScheduled - timings.podCreated : 0;
        const pendingMs = timings.containerStarted ? timings.containerStarted - (timings.podScheduled || timings.podCreated) : 0;
        const runningMs = timings.containerFinished ? timings.containerFinished - timings.containerStarted : 0;
        
        if (pendingMs > 0) argoPendingTrend.add(pendingMs);
        if (runningMs > 0) argoRunningTrend.add(runningMs);
        
        argoTrend.add(duration);
        argoPollCountTrend.add(pollCount);
        
        console.log(`[Argo] ✅ ${name} completed in ${duration}ms`);
        console.log(`[Argo]    📊 Breakdown:`);
        console.log(`[Argo]       Submit:     ${submitTime}ms`);
        console.log(`[Argo]       Pod create: ${timings.podCreated - timings.submitEnd}ms`);
        console.log(`[Argo]       Scheduling: ${schedulingMs}ms`);
        console.log(`[Argo]       Pending:    ${pendingMs}ms (image pull, init)`);
        console.log(`[Argo]       Running:    ${runningMs}ms (actual execution)`);
        console.log(`[Argo]       Polls:      ${pollCount}`);
        
        cleanupArgoWorkflow(name);
        return;
      }
      
      if (podPhase === 'Failed') {
        const reason = mainContainer?.state?.terminated?.reason || 'Unknown';
        const message = mainContainer?.state?.terminated?.message || '';
        console.error(`[Argo] ❌ Pod failed: ${reason} - ${message}`);
        cleanupArgoWorkflow(name);
        fail(`Argo pod failed: ${reason}`);
      }
    }

    sleep(0.3);
  }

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

  waitForKnativeReady(name);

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

  cleanupKnativeService(name);
}

/* ================= KNATIVE CLEANUP ================= */
function cleanupKnativeService(name) {
  const delRes = http.del(`${K8S_API}/${name}`, null, params);
  if (delRes.status >= 400 && delRes.status !== 404) {
    console.warn(`[Knative] Delete failed for ${name}: HTTP ${delRes.status}`);
    return;
  }
  
  const deadline = Date.now() + 60000;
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

  const start = Date.now();
  const res = hitService(host);

  if (res.status !== 200) {
    fail(`Warm request failed: ${res.status}`);
  }
  console.log(`[Kn Warm] Workflow ${name} Succeeded in ${Date.now() - start}ms`);
  knativeWarmTrend.add(Date.now() - start);
}

/* ================= KNATIVE FAAS COLD ================= 
   True FaaS cold start test:
   - Creates a new function service
   - Waits for it to be ready
   - Invokes with event payload
   - Measures total cold start + execution time
   - Cleans up after each iteration
========================================================= */
export function runKnativeFaasCold() {
  const name = `kn-faas-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const host = `${name}.${BENCH_NS}.127.0.0.1.nip.io`;
  const start = Date.now();

  // Create FaaS service with scale-to-zero configuration
  const createRes = http.post(
    K8S_API,
    JSON.stringify({
      apiVersion: 'serving.knative.dev/v1',
      kind: 'Service',
      metadata: { name },
      spec: {
        template: {
          metadata: {
            annotations: {
              'autoscaling.knative.dev/min-scale': '0',
              'autoscaling.knative.dev/max-scale': '1',
              'autoscaling.knative.dev/scale-to-zero-pod-retention-period': '0s',
            }
          },
          spec: {
            containerConcurrency: 1,  // True FaaS: one request per instance
            containers: [
              {
                image: IMAGE,
                imagePullPolicy: 'Never',
                ports: [{ containerPort: 8080 }],
                command: KNATIVE_FAAS_CMD,
                resources: {
                  limits: { cpu: '500m', memory: '256Mi' },
                  requests: { cpu: '100m', memory: '128Mi' }
                }
              },
            ],
          },
        },
      },
    }),
    params
  );

  if (createRes.status >= 400) {
    console.error(`[Kn FaaS] Create failed: ${createRes.status} - ${createRes.body}`);
    fail('Knative FaaS service creation failed');
  }

  const createTime = Date.now() - start;
  console.log(`[Kn FaaS] ⏱ T+${createTime}ms: Service ${name} created`);

  // Wait for service to be ready
  waitForKnativeReady(name);
  const readyTime = Date.now() - start;
  console.log(`[Kn FaaS] ⏱ T+${readyTime}ms: Service ready`);

  // Invoke the function with event payload
  const invokeStart = Date.now();
  const deadline = Date.now() + 60000;
  let response = null;
  let execMs = 0;

  while (Date.now() < deadline) {
    const res = http.post(
      GATEWAY,
      JSON.stringify({ iterations: 50000, timestamp: Date.now() }),
      {
        headers: { 
          Host: host, 
          'Content-Type': 'application/json' 
        },
        timeout: '30s'
      }
    );

    if (res.status === 200) {
      try {
        response = res.json();
        execMs = response.exec_ms || 0;
      } catch (e) {
        // Response might not be JSON, that's ok
      }
      
      const totalTime = Date.now() - start;
      const invokeTime = Date.now() - invokeStart;
      
      knativeFaasColdTrend.add(totalTime);
      if (execMs > 0) {
        knativeFaasExecTrend.add(execMs);
      }
      
      console.log(`[Kn FaaS] ✅ ${name} completed in ${totalTime}ms`);
      console.log(`[Kn FaaS]    📊 Breakdown:`);
      console.log(`[Kn FaaS]       Create:     ${createTime}ms`);
      console.log(`[Kn FaaS]       Ready:      ${readyTime - createTime}ms`);
      console.log(`[Kn FaaS]       Invoke:     ${invokeTime}ms`);
      console.log(`[Kn FaaS]       Exec (fn):  ${execMs}ms`);
      
      cleanupKnativeService(name);
      return;
    }

    if (res.status >= 500) {
      console.warn(`[Kn FaaS] Invoke returned ${res.status}, retrying...`);
    }
    
    sleep(0.5);
  }

  cleanupKnativeService(name);
  fail(`Knative FaaS ${name} invocation timed out`);
}

/* ================= KNATIVE FAAS WARM ================= 
   FaaS warm invocation test:
   - Uses a pre-existing warm FaaS service
   - Measures invocation latency when already scaled up
   - Simulates rapid function invocations
========================================================= */
let faasWarmServiceCreated = false;
const FAAS_WARM_SERVICE = 'faas-warm-service';

function ensureFaasWarmService() {
  if (faasWarmServiceCreated) return;
  
  // Check if service exists
  const checkRes = http.get(`${K8S_API}/${FAAS_WARM_SERVICE}`);
  if (checkRes.status === 200) {
    faasWarmServiceCreated = true;
    return;
  }
  
  // Create the warm FaaS service
  const createRes = http.post(
    K8S_API,
    JSON.stringify({
      apiVersion: 'serving.knative.dev/v1',
      kind: 'Service',
      metadata: { 
        name: FAAS_WARM_SERVICE,
      },
      spec: {
        template: {
          metadata: {
            annotations: {
              'autoscaling.knative.dev/min-scale': '1',  // Keep warm
              'autoscaling.knative.dev/max-scale': '5',
            }
          },
          spec: {
            containerConcurrency: 10,
            containers: [
              {
                image: IMAGE,
                imagePullPolicy: 'Never',
                ports: [{ containerPort: 8080 }],
                command: KNATIVE_FAAS_CMD,
                resources: {
                  limits: { cpu: '500m', memory: '256Mi' },
                  requests: { cpu: '100m', memory: '128Mi' }
                }
              },
            ],
          },
        },
      },
    }),
    params
  );

  if (createRes.status >= 400 && createRes.status !== 409) {
    console.error(`[Kn FaaS Warm] Create failed: ${createRes.status}`);
    fail('Failed to create warm FaaS service');
  }

  waitForKnativeReady(FAAS_WARM_SERVICE);
  
  // Prime the service with initial request
  const host = `${FAAS_WARM_SERVICE}.${BENCH_NS}.127.0.0.1.nip.io`;
  const primeDeadline = Date.now() + 30000;
  while (Date.now() < primeDeadline) {
    const res = http.post(
      GATEWAY,
      JSON.stringify({ iterations: 1000 }),
      { headers: { Host: host, 'Content-Type': 'application/json' }, timeout: '10s' }
    );
    if (res.status === 200) {
      console.log('[Kn FaaS Warm] Service primed and ready');
      break;
    }
    sleep(0.5);
  }
  
  faasWarmServiceCreated = true;
}

export function runKnativeFaasWarm() {
  const start = Date.now();
  ensureFaasWarmService();
  
  const host = `${FAAS_WARM_SERVICE}.${BENCH_NS}.127.0.0.1.nip.io`;
  
  const res = http.post(
    GATEWAY,
    JSON.stringify({ iterations: 50000, timestamp: Date.now() }),
    {
      headers: { 
        Host: host, 
        'Content-Type': 'application/json' 
      },
      timeout: '30s'
    }
  );

  const totalTime = Date.now() - start;

  if (res.status !== 200) {
    console.error(`[Kn FaaS Warm] Request failed: ${res.status}`);
    fail(`FaaS warm request failed: ${res.status}`);
  }

  let execMs = 0;
  try {
    const response = res.json();
    execMs = response.exec_ms || 0;
    if (execMs > 0) {
      knativeFaasExecTrend.add(execMs);
    }
  } catch (e) {
    // Response parsing failed, continue
  }

  knativeFaasWarmTrend.add(totalTime);
  console.log(`[Kn FaaS Warm] ✅ Invocation completed in ${totalTime}ms (exec: ${execMs}ms)`);
}