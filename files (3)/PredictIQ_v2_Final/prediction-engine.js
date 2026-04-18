/**
 * PredictIQ — Prediction Engine
 * ================================
 * A self-contained, in-process ML-style prediction engine.
 *
 * Features:
 *   - Weighted Z-score anomaly detection (spike + drift)
 *   - Compound sensor correlation scoring
 *   - Remaining Useful Life (RUL) estimation
 *   - Failure mode classification
 *   - Confidence intervals on predictions
 *
 * Usage:
 *   const engine = require('./prediction-engine');
 *   engine.learn(machineId, historicalReadings);
 *   const pred = engine.predict(machineId, liveWindow);
 */

// ── Sensor config ─────────────────────────────────────────────────────────────
const SENSORS = ["temperature_C", "vibration_mm_s", "rpm", "current_A"];

const SENSOR_WEIGHT = {
  vibration_mm_s: 0.35,
  temperature_C:  0.30,
  current_A:      0.25,
  rpm:            0.10,
};

const SENSOR_LABELS = {
  temperature_C:  "Temperature",
  vibration_mm_s: "Vibration",
  current_A:      "Motor Current",
  rpm:            "Shaft RPM",
};

// Z-score thresholds
const Z_SPIKE = 2.5;   // single-reading spike
const Z_DRIFT = 1.8;   // rolling-mean drift

// Failure mode patterns per sensor anomaly direction
const FAILURE_MODES = {
  vibration_mm_s: {
    HIGH: { label: "Bearing Damage / Imbalance",   severity: "critical" },
    LOW:  { label: "Load Drop / Decoupling",        severity: "warning"  },
  },
  temperature_C: {
    HIGH: { label: "Cooling Failure / Friction",    severity: "critical" },
    LOW:  { label: "Sensor Fault / Cold Start",     severity: "info"     },
  },
  current_A: {
    HIGH: { label: "Motor Overload / Short Circuit", severity: "critical" },
    LOW:  { label: "Partial Stall / Phase Loss",    severity: "warning"  },
  },
  rpm: {
    HIGH: { label: "Runaway Speed / Governor Fault", severity: "warning"  },
    LOW:  { label: "Blockage / Belt Slip",           severity: "warning"  },
  },
};

// ── State ─────────────────────────────────────────────────────────────────────
const models = {}; // machineId → { baseline, trained, trainedAt, readingCount }

// ── Math helpers ──────────────────────────────────────────────────────────────
function mean(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

function std(arr, mu) {
  const m = mu ?? mean(arr);
  if (arr.length < 2) return 0.01;
  return Math.sqrt(arr.reduce((s, v) => s + (v - m) ** 2, 0) / arr.length) || 0.01;
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// ── Training ──────────────────────────────────────────────────────────────────
/**
 * Learn per-sensor baseline statistics from historical data.
 * Only uses "running" readings to avoid contaminating the baseline.
 * @param {string} machineId
 * @param {object[]} readings   Array of sensor reading objects
 */
function learn(machineId, readings) {
  if (!readings || readings.length < 10) {
    console.warn(`[engine] ${machineId}: insufficient history (${readings?.length ?? 0} readings)`);
    return;
  }
  const baseline = {};
  const clean = readings.filter(r => r.status === "running" || !r.status);
  for (const s of SENSORS) {
    const vals = clean.map(r => r[s]).filter(v => v != null && isFinite(v));
    if (vals.length < 5) continue;
    const mu  = mean(vals);
    const sig = std(vals, mu);
    // Percentile-based thresholds (p5 / p95)
    const sorted = [...vals].sort((a, b) => a - b);
    const p05 = sorted[Math.floor(sorted.length * 0.05)];
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    baseline[s] = { mean: mu, std: sig, p05, p95, n: vals.length };
  }
  models[machineId] = {
    baseline,
    trained:      true,
    trainedAt:    new Date().toISOString(),
    readingCount: readings.length,
  };
  console.log(`[engine] ${machineId}: baseline learned from ${readings.length} readings`);
}

// ── Anomaly detection ─────────────────────────────────────────────────────────
/**
 * Detect per-sensor anomalies in the latest reading vs. rolling window.
 */
function detectAnomalies(machineId, window) {
  const model = models[machineId];
  if (!model?.trained || window.length < 3) return [];

  const latest   = window[window.length - 1];
  const baseline = model.baseline;
  const anomalies = [];

  for (const s of SENSORS) {
    const bl = baseline[s];
    if (!bl) continue;
    const v = latest[s];
    if (v == null) continue;

    const z = (v - bl.mean) / bl.std;

    // Spike
    if (Math.abs(z) > Z_SPIKE) {
      const dir = z > 0 ? "HIGH" : "LOW";
      const mode = FAILURE_MODES[s]?.[dir] || { label: "Unknown anomaly", severity: "warning" };
      anomalies.push({
        type: "spike", sensor: s, value: v, z: parseFloat(z.toFixed(2)),
        direction: dir, ...mode,
      });
      continue;
    }

    // Drift — rolling mean vs baseline
    if (window.length >= 15) {
      const recent = window.slice(-15).map(r => r[s]).filter(v => v != null);
      if (recent.length >= 10) {
        const rollingMu = mean(recent);
        const driftZ    = (rollingMu - bl.mean) / bl.std;
        if (Math.abs(driftZ) > Z_DRIFT) {
          const dir  = driftZ > 0 ? "HIGH" : "LOW";
          const mode = FAILURE_MODES[s]?.[dir] || { label: "Drift anomaly", severity: "warning" };
          anomalies.push({
            type: "drift", sensor: s, value: v,
            z: parseFloat(driftZ.toFixed(2)),
            rollingMean: parseFloat(rollingMu.toFixed(3)),
            direction: dir, ...mode,
          });
        }
      }
    }
  }

  return anomalies;
}

// ── Risk score ────────────────────────────────────────────────────────────────
/**
 * Compute a 0–100 risk score from detected anomalies and machine status.
 */
function scoreRisk(anomalies, machineStatus) {
  let score = 0;

  for (const a of anomalies) {
    const w  = SENSOR_WEIGHT[a.sensor] ?? 0.1;
    const zv = Math.abs(a.z);
    score += w * clamp(zv / Z_SPIKE, 0, 2.0);
  }

  // Compound amplifier: multiple sensors failing simultaneously
  if (anomalies.length >= 2) score *= 1.3;
  if (anomalies.length >= 3) score *= 1.2;

  // Machine status floor
  if (machineStatus === "warning") score = Math.max(score, 0.50);
  if (machineStatus === "fault")   score = Math.max(score, 0.85);

  return clamp(score, 0, 1) * 100;
}

// ── Remaining Useful Life (RUL) ───────────────────────────────────────────────
/**
 * Estimate RUL in hours based on current risk trajectory.
 * Uses a simple linear degradation model from the rolling window.
 */
function estimateRUL(machineId, window, riskScore) {
  if (window.length < 10 || riskScore < 5) return null;

  const model    = models[machineId];
  const baseline = model?.baseline;
  if (!baseline) return null;

  // Use vibration as the primary degradation indicator (highest weight)
  const sensor = "vibration_mm_s";
  const bl = baseline[sensor];
  if (!bl) return null;

  const vals = window.map(r => r[sensor]).filter(v => v != null);
  if (vals.length < 5) return null;

  // Simple linear regression: slope of sensor over recent window
  const n     = vals.length;
  const xMean = (n - 1) / 2;
  const yMean = mean(vals);
  let   num   = 0, den = 0;
  for (let i = 0; i < n; i++) {
    num += (i - xMean) * (vals[i] - yMean);
    den += (i - xMean) ** 2;
  }
  const slope = den !== 0 ? num / den : 0; // units/tick

  if (slope <= 0) return { hours: ">72h", confidence: "low", trend: "stable" };

  // Ticks are seconds (1 Hz SSE), failure threshold is p95 of baseline
  const failureThreshold = bl.p95 * 1.5;
  const ticksToFail = (failureThreshold - vals[n - 1]) / slope;
  const hoursToFail = ticksToFail / 3600;

  const confidence = hoursToFail < 1 ? "high" : hoursToFail < 6 ? "medium" : "low";
  const hoursStr   = hoursToFail < 1
    ? `~${Math.max(1, Math.round(ticksToFail / 60))} min`
    : hoursToFail < 72
      ? `~${hoursToFail.toFixed(1)}h`
      : ">72h";

  return { hours: hoursStr, hoursRaw: parseFloat(hoursToFail.toFixed(1)), confidence, trend: slope > 0 ? "degrading" : "stable", slope: parseFloat(slope.toFixed(4)) };
}

// ── Main predict ──────────────────────────────────────────────────────────────
/**
 * Generate a full prediction report for a machine.
 *
 * @param {string}   machineId
 * @param {object[]} liveWindow  Recent readings (last 60 or fewer)
 * @returns {PredictionResult}
 */
function predict(machineId, liveWindow) {
  if (!liveWindow || liveWindow.length === 0) {
    return { machineId, status: "NO_DATA", riskScore: 0, anomalies: [], rul: null, timestamp: new Date().toISOString() };
  }

  const latest    = liveWindow[liveWindow.length - 1];
  const anomalies = detectAnomalies(machineId, liveWindow);
  const riskScore = scoreRisk(anomalies, latest.status);
  const rul       = estimateRUL(machineId, liveWindow, riskScore);

  // Overall status
  let predStatus;
  if (riskScore > 80 || latest.status === "fault")   predStatus = "CRITICAL";
  else if (riskScore > 50 || latest.status === "warning") predStatus = "WARNING";
  else predStatus = "NORMAL";

  // Primary failure mode (highest severity anomaly)
  const primary = anomalies.find(a => a.severity === "critical") ||
                  anomalies.find(a => a.severity === "warning")  ||
                  anomalies[0] || null;

  // Human-readable summary
  const summary = buildSummary(machineId, anomalies, riskScore, predStatus, rul);

  return {
    machineId,
    status:           predStatus,
    riskScore:        parseFloat(riskScore.toFixed(1)),
    failureProbability: parseFloat((riskScore / 100).toFixed(3)),
    anomalies,
    primaryFailureMode: primary ? primary.label : null,
    rul,
    summary,
    latestReading:    latest,
    timestamp:        new Date().toISOString(),
  };
}

// ── Summary builder ───────────────────────────────────────────────────────────
function buildSummary(machineId, anomalies, riskScore, status, rul) {
  const parts = [];
  if (status === "CRITICAL") parts.push(`⚠️ ${machineId} is in CRITICAL state.`);
  else if (status === "WARNING") parts.push(`⚡ ${machineId} requires attention.`);
  else parts.push(`✅ ${machineId} operating normally.`);

  for (const a of anomalies) {
    const friendly = SENSOR_LABELS[a.sensor] || a.sensor;
    if (a.type === "spike") {
      parts.push(`${friendly} spiked ${a.direction === "HIGH" ? "above" : "below"} threshold (z=${a.z}): ${a.label}.`);
    } else {
      parts.push(`${friendly} is drifting ${a.direction === "HIGH" ? "upward" : "downward"} (z=${a.z}): ${a.label}.`);
    }
  }
  if (anomalies.length >= 2) parts.push(`Compound failure signature detected (${anomalies.length} sensors abnormal).`);
  if (rul && rul.hoursRaw < 72) parts.push(`Estimated RUL: ${rul.hours} (${rul.confidence} confidence).`);
  parts.push(`Risk: ${riskScore.toFixed(0)}%`);
  return parts.join(" | ");
}

// ── Model info ────────────────────────────────────────────────────────────────
function modelInfo(machineId) {
  return models[machineId] || { trained: false };
}

function allModels() {
  return Object.fromEntries(
    Object.entries(models).map(([id, m]) => [id, {
      trained: m.trained, trainedAt: m.trainedAt, readingCount: m.readingCount,
      sensors: Object.keys(m.baseline || {}),
    }])
  );
}

module.exports = { learn, predict, detectAnomalies, scoreRisk, estimateRUL, modelInfo, allModels, SENSORS, SENSOR_LABELS };
