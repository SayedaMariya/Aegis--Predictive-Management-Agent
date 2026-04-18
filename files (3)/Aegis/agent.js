/**
 * HACK MALENDAU 2026 — Predictive Maintenance AI Agent
 * =====================================================
 * Layer 1: Multi-machine ingestion + dynamic baseline learning
 * Layer 2: Autonomous decision loop, risk scoring, alert prioritization
 * Bonus:   Auto-scheduling with priority queue
 *
 * Run: node agent.js
 * Requires server to be running on http://localhost:3000
 */

const EventSource = require("eventsource");
const fetch       = (...args) => import("node-fetch").then(m => m.default(...args));

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const MACHINES  = ["CNC_01", "CNC_02", "PUMP_03", "CONVEYOR_04"];

// ── Config ────────────────────────────────────────────────────────────────────
const CONFIG = {
  // Spike: reading > baseline + Z_SCORE_THRESHOLD * stddev
  Z_SCORE_THRESHOLD:    2.5,
  // Drift: rolling mean shifted by DRIFT_THRESHOLD * stddev
  DRIFT_THRESHOLD:      1.8,
  // Compound: multiple sensors anomalous simultaneously
  COMPOUND_MIN_SENSORS: 2,
  // Transient suppression: alert only if anomaly persists N consecutive ticks
  SPIKE_CONFIRM_TICKS:  3,
  // How many live readings to keep in rolling window
  WINDOW_SIZE:          60,
  // How often to re-evaluate risk (ms)
  EVAL_INTERVAL_MS:     3000,
  // Cooldown between alerts per machine (ms)
  ALERT_COOLDOWN_MS:    60_000,
  // Auto-schedule if risk score exceeds this
  SCHEDULE_THRESHOLD:   0.75,
};

// ── State ─────────────────────────────────────────────────────────────────────
const state = {};
for (const m of MACHINES) {
  state[m] = {
    baseline:        null,   // { mean, std } per sensor, learned from history
    window:          [],     // last N live readings
    anomalyStreak:   {},     // sensor → consecutive anomalous ticks
    lastAlertAt:     0,
    lastScheduledAt: 0,
    riskScore:       0,
    streamActive:    false,
    reconnectTimer:  null,
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────
const SENSORS = ["temperature_C", "vibration_mm_s", "rpm", "current_A"];

function mean(arr) {
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function std(arr, mu) {
  const m = mu ?? mean(arr);
  return Math.sqrt(arr.reduce((s, v) => s + (v - m) ** 2, 0) / arr.length);
}

/**
 * Compute per-sensor baselines (mean + std) from historical data.
 * Uses only "running" readings to avoid skewing baselines with known anomalies.
 */
function computeBaseline(readings) {
  const baseline = {};
  for (const sensor of SENSORS) {
    const vals = readings
      .filter(r => r.status === "running")
      .map(r => r[sensor])
      .filter(v => v != null);
    if (vals.length < 10) continue;
    const mu  = mean(vals);
    const sig = std(vals, mu);
    baseline[sensor] = { mean: mu, std: Math.max(sig, 0.01) };
  }
  return baseline;
}

/**
 * Returns an anomaly descriptor for a single sensor reading, or null if normal.
 * Detects: spike (z-score), drift (rolling mean shift).
 */
function detectSensorAnomaly(machineId, sensor, currentValue) {
  const s   = state[machineId];
  const bl  = s.baseline?.[sensor];
  if (!bl) return null;

  const z = (currentValue - bl.mean) / bl.std;

  // Spike detection
  if (Math.abs(z) > CONFIG.Z_SCORE_THRESHOLD) {
    return { type: "spike", sensor, value: currentValue, z: z.toFixed(2), direction: z > 0 ? "HIGH" : "LOW" };
  }

  // Drift detection: rolling mean vs baseline mean
  if (s.window.length >= 20) {
    const recent = s.window.slice(-20).map(r => r[sensor]).filter(v => v != null);
    if (recent.length >= 10) {
      const rollingMean = mean(recent);
      const drift = (rollingMean - bl.mean) / bl.std;
      if (Math.abs(drift) > CONFIG.DRIFT_THRESHOLD) {
        return { type: "drift", sensor, value: currentValue, driftZ: drift.toFixed(2), direction: drift > 0 ? "UP" : "DOWN" };
      }
    }
  }

  return null;
}

/**
 * Risk score [0, 1]:
 *   - Weighted by sensor criticality
 *   - Amplified by compound anomalies
 *   - Penalty for machine status=warning/fault
 */
const SENSOR_WEIGHT = {
  vibration_mm_s: 0.35,
  temperature_C:  0.30,
  current_A:      0.25,
  rpm:            0.10,
};

function computeRiskScore(machineId, anomalies, status) {
  let score = 0;
  for (const a of anomalies) {
    const w  = SENSOR_WEIGHT[a.sensor] ?? 0.1;
    const zv = Math.abs(parseFloat(a.z ?? a.driftZ ?? "1"));
    score += w * Math.min(zv / CONFIG.Z_SCORE_THRESHOLD, 2.0);
  }
  // Compound bonus
  if (anomalies.length >= CONFIG.COMPOUND_MIN_SENSORS) score *= 1.3;
  // Status penalty
  if (status === "warning") score = Math.max(score, 0.5);
  if (status === "fault")   score = Math.max(score, 0.85);
  return Math.min(score, 1.0);
}

/**
 * Plain-English explanation generator for the alert reason.
 */
function buildExplanation(machineId, anomalies, riskScore, status) {
  if (anomalies.length === 0 && status !== "fault") return null;

  const lines = [];

  if (status === "fault") lines.push(`⚠️  Machine ${machineId} is in FAULT state.`);
  else if (status === "warning") lines.push(`⚠️  Machine ${machineId} has entered WARNING state.`);

  for (const a of anomalies) {
    const friendly = {
      vibration_mm_s: "vibration",
      temperature_C:  "temperature",
      current_A:      "motor current",
      rpm:            "RPM",
    }[a.sensor] ?? a.sensor;

    if (a.type === "spike") {
      lines.push(
        `📈 ${friendly} spiked ${a.direction === "HIGH" ? "above" : "below"} normal range ` +
        `(z=${a.z}, value=${a.value}). Possible cause: ${spikeCause(a.sensor, a.direction)}.`
      );
    } else if (a.type === "drift") {
      lines.push(
        `📉 ${friendly} is drifting ${a.direction === "UP" ? "upward" : "downward"} ` +
        `over time (drift z=${a.driftZ}). Possible cause: ${driftCause(a.sensor, a.direction)}.`
      );
    }
  }

  if (anomalies.length >= CONFIG.COMPOUND_MIN_SENSORS) {
    lines.push(`🔗 Compound anomaly: ${anomalies.length} sensors are abnormal simultaneously, increasing failure probability.`);
  }

  lines.push(`Risk score: ${(riskScore * 100).toFixed(0)}%`);
  return lines.join(" | ");
}

function spikeCause(sensor, dir) {
  const causes = {
    vibration_mm_s: { HIGH: "bearing damage or imbalance", LOW: "load drop" },
    temperature_C:  { HIGH: "cooling failure or friction", LOW: "sensor fault" },
    current_A:      { HIGH: "motor overload or short", LOW: "partial stall" },
    rpm:            { HIGH: "runaway speed", LOW: "mechanical resistance" },
  };
  return causes[sensor]?.[dir] ?? "unknown";
}

function driftCause(sensor, dir) {
  const causes = {
    vibration_mm_s: { UP: "progressive bearing wear", DOWN: "unusual damping" },
    temperature_C:  { UP: "gradual cooling degradation", DOWN: "load reduction" },
    current_A:      { UP: "increasing mechanical load", DOWN: "efficiency loss" },
    rpm:            { DOWN: "developing clog or blockage", UP: "load decreasing" },
  };
  return causes[sensor]?.[dir] ?? "ongoing trend";
}

// ── API calls ─────────────────────────────────────────────────────────────────
async function postAlert(machineId, reason, reading, riskScore = null) {
  try {
    const res = await fetch(`${BASE_URL}/alert`, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ machine_id: machineId, reason, reading, risk_score: riskScore }),
    });
    const data = await res.json();
    log(`🚨 ALERT sent → ${machineId}: ${reason.slice(0, 80)}…`);
    return data;
  } catch (err) {
    log(`❌  Failed to POST /alert: ${err.message}`);
  }
}

async function scheduleMaintenance(machineId) {
  try {
    const res = await fetch(`${BASE_URL}/schedule-maintenance`, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ machine_id: machineId }),
    });
    const data = await res.json();
    if (data.booking) {
      log(`🔧 MAINTENANCE SCHEDULED → ${machineId} | slot: ${data.booking.slot} | id: ${data.booking.id}`);
    }
    return data;
  } catch (err) {
    log(`❌  Failed to POST /schedule-maintenance: ${err.message}`);
  }
}

async function fetchHistory(machineId) {
  try {
    const res  = await fetch(`${BASE_URL}/history/${machineId}`);
    const data = await res.json();
    return data.readings ?? [];
  } catch (err) {
    log(`❌  Failed to GET /history/${machineId}: ${err.message}`);
    return [];
  }
}

// ── Priority Queue ─────────────────────────────────────────────────────────────
// Holds pending escalations sorted by risk score (highest first)
const priorityQueue = [];

function enqueue(entry) {
  priorityQueue.push(entry);
  priorityQueue.sort((a, b) => b.riskScore - a.riskScore);
}

async function drainQueue() {
  while (priorityQueue.length > 0) {
    const entry = priorityQueue.shift();
    await postAlert(entry.machineId, entry.reason, entry.reading, entry.riskScore);
    // Auto-schedule if risk is high enough or machine has entered warning/fault state
    const shouldSchedule = entry.riskScore >= CONFIG.SCHEDULE_THRESHOLD || (entry.reading?.status && entry.reading.status !== "running");
    if (shouldSchedule) {
      const s = state[entry.machineId];
      const now = Date.now();
      if (now - s.lastScheduledAt > 300_000) { // max 1 schedule per 5 min per machine
        s.lastScheduledAt = now;
        await scheduleMaintenance(entry.machineId);
      }
    }
    // Small delay between API calls to avoid hammering
    await sleep(200);
  }
}

// ── Evaluation Loop ───────────────────────────────────────────────────────────
/**
 * Called every EVAL_INTERVAL_MS.
 * For each machine: checks for sustained anomalies and queues alerts.
 * Multi-machine prioritisation happens inside drainQueue().
 */
async function evaluateMachines() {
  for (const machineId of MACHINES) {
    const s = state[machineId];
    if (!s.baseline || s.window.length < 5) continue;

    const latest = s.window[s.window.length - 1];
    if (!latest) continue;

    // Detect anomalies on latest reading
    const anomalies = [];
    for (const sensor of SENSORS) {
      const a = detectSensorAnomaly(machineId, sensor, latest[sensor]);
      if (a) {
        s.anomalyStreak[sensor] = (s.anomalyStreak[sensor] ?? 0) + 1;
        // Only count as sustained if confirmed over N ticks
        if (s.anomalyStreak[sensor] >= CONFIG.SPIKE_CONFIRM_TICKS) {
          anomalies.push(a);
        }
      } else {
        s.anomalyStreak[sensor] = 0;
      }
    }

    const riskScore = computeRiskScore(machineId, anomalies, latest.status);
    s.riskScore = riskScore;

    const now = Date.now();
    const cooldownOk = (now - s.lastAlertAt) > CONFIG.ALERT_COOLDOWN_MS;

    if ((anomalies.length > 0 || latest.status !== "running") && cooldownOk) {
      const reason = buildExplanation(machineId, anomalies, riskScore, latest.status);
      if (reason) {
        s.lastAlertAt = now;
        enqueue({ machineId, reason, riskScore, reading: latest });
      }
    }
  }

  // Drain the priority queue (highest risk first)
  await drainQueue();
}

// ── SSE Stream Connector ──────────────────────────────────────────────────────
function connectStream(machineId) {
  const s = state[machineId];
  s.streamActive = false;

  log(`📡 Connecting stream → ${machineId}…`);
  const es = new EventSource(`${BASE_URL}/stream/${machineId}`);

  es.onopen = () => {
    s.streamActive = true;
    log(`✅ Stream connected → ${machineId}`);
  };

  es.onmessage = (event) => {
    try {
      const reading = JSON.parse(event.data);
      s.window.push(reading);
      if (s.window.length > CONFIG.WINDOW_SIZE) s.window.shift();
    } catch {}
  };

  es.onerror = () => {
    es.close();
    s.streamActive = false;
    log(`⚠️  Stream lost → ${machineId}. Reconnecting in 5s…`);
    // Flag data absence as a signal
    if (state[machineId].window.length > 0) {
      const last = state[machineId].window[state[machineId].window.length - 1];
      const gap  = Date.now() - new Date(last.timestamp).getTime();
      if (gap > 10_000) {
        log(`🔴 DATA GAP detected for ${machineId} (${(gap / 1000).toFixed(0)}s). Possible sensor/network failure.`);
        postAlert(machineId, `Data stream interrupted for ${machineId} — no readings for ${(gap/1000).toFixed(0)}s. Possible sensor or network failure.`, null);
      }
    }
    clearTimeout(s.reconnectTimer);
    s.reconnectTimer = setTimeout(() => connectStream(machineId), 5000);
  };
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────
async function bootstrap() {
  log("╔══════════════════════════════════════════════════════════╗");
  log("║  🤖  PREDICTIVE MAINTENANCE AI AGENT — STARTING UP       ║");
  log("╚══════════════════════════════════════════════════════════╝");

  // Phase 1: Learn baselines from 7-day history
  log("\n📚 Phase 1: Loading historical baselines…");
  await Promise.all(
    MACHINES.map(async (machineId) => {
      const readings = await fetchHistory(machineId);
      if (readings.length > 0) {
        state[machineId].baseline = computeBaseline(readings);
        const bl = state[machineId].baseline;
        log(`   ✅ ${machineId}: baseline learned from ${readings.length} readings`);
        for (const sensor of SENSORS) {
          if (bl[sensor]) {
            log(`      ${sensor.padEnd(18)}: mean=${bl[sensor].mean.toFixed(2)}, std=${bl[sensor].std.toFixed(2)}`);
          }
        }
      } else {
        log(`   ⚠️  ${machineId}: no history — will learn from live stream`);
      }
    })
  );

  // Phase 2: Connect to all 4 live streams
  log("\n📡 Phase 2: Connecting to live sensor streams…");
  for (const machineId of MACHINES) {
    connectStream(machineId);
    await sleep(300); // stagger connections slightly
  }

  // Phase 3: Start autonomous evaluation loop
  log("\n🔄 Phase 3: Starting autonomous evaluation loop…");
  log(`   Evaluation interval : ${CONFIG.EVAL_INTERVAL_MS}ms`);
  log(`   Alert cooldown       : ${CONFIG.ALERT_COOLDOWN_MS / 1000}s`);
  log(`   Z-score threshold    : ${CONFIG.Z_SCORE_THRESHOLD}`);
  log(`   Drift threshold      : ${CONFIG.DRIFT_THRESHOLD}`);
  log(`   Spike confirm ticks  : ${CONFIG.SPIKE_CONFIRM_TICKS}`);
  log(`   Auto-schedule at     : risk ≥ ${CONFIG.SCHEDULE_THRESHOLD * 100}%\n`);

  setInterval(evaluateMachines, CONFIG.EVAL_INTERVAL_MS);

  // Status logger every 30 seconds
  setInterval(logStatus, 30_000);
}

function logStatus() {
  log("\n── Agent Status ──────────────────────────────────────────");
  for (const m of MACHINES) {
    const s = state[m];
    const streamIcon = s.streamActive ? "🟢" : "🔴";
    const risk = (s.riskScore * 100).toFixed(0).padStart(3);
    log(`  ${streamIcon} ${m.padEnd(14)} | Risk: ${risk}% | Window: ${s.window.length} readings | Baseline: ${s.baseline ? "✓" : "—"}`);
  }
  log(`  📋 Priority queue: ${priorityQueue.length} pending alerts`);
  log("──────────────────────────────────────────────────────────\n");
}

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] ${msg}`);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ── Entrypoint ────────────────────────────────────────────────────────────────
bootstrap().catch(err => {
  console.error("Fatal agent error:", err);
  process.exit(1);
});
