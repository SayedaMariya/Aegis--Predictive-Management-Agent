/**
 * PredictIQ — Main Server
 * ========================
 * Real-time predictive maintenance platform for Hack Malendau 2026.
 *
 * Endpoints:
 *   GET  /                            Web dashboard
 *   GET  /stream/:machine_id          SSE live sensor feed (1 Hz)
 *   GET  /events                      Global SSE for alerts + tickets
 *   GET  /history/:machine_id         7-day historical readings
 *   GET  /machines                    Machine list + baselines
 *   POST /alert                       Create alert
 *   GET  /alerts                      All alerts
 *   POST /schedule-maintenance        Book maintenance slot
 *   GET  /maintenances                All booked maintenance
 *   GET  /tickets                     All tickets
 *   POST /api/tickets                 Create ticket manually
 *   PATCH /api/tickets/:id            Update ticket status
 *   GET  /api/predictions/:machine_id Live risk prediction
 *   GET  /api/predictions             All machine predictions
 *   GET  /api/models                  ML model info
 *   GET  /status                      Server health
 *   GET  /test-email                  Test SMTP config
 *   GET  /test-whatsapp               Test WhatsApp config
 */

require("dotenv").config();

const express  = require("express");
const cors     = require("cors");
const path     = require("path");

const { generateAllHistory, generateReading, MACHINES, BASELINES } = require("./generate-history");
const notify = require("./notifications");
const engine = require("./prediction-engine");

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ── Boot: generate 7-day history & train prediction models ────────────────────
console.log("\n⚙️   Generating 7-day sensor history…");
const HISTORY = generateAllHistory();
console.log(`✅  History ready: ${Object.keys(HISTORY).length} machines × ${HISTORY[MACHINES[0]].length} readings each.`);

console.log("🤖  Training prediction models from historical data…");
for (const m of MACHINES) {
  engine.learn(m, HISTORY[m]);
}
console.log("✅  All models trained.\n");

// ── In-memory stores ──────────────────────────────────────────────────────────
const alerts       = [];  // { id, machine_id, reason, severity, triggered_at, reading }
const maintenances = [];  // { id, machine_id, slot, booked_at, technician }
const tickets      = [];  // { id, machine_id, issue, priority, status, created_at }

// ── Live state per machine ────────────────────────────────────────────────────
const liveState  = {};
const liveWindow = {}; // rolling 60-reading window per machine

for (const m of MACHINES) {
  const b = BASELINES[m];
  liveState[m]  = { temp: b.temp, vib: b.vib, rpm: b.rpm, current: b.current, tick: 0 };
  liveWindow[m] = [];
}

// ── Auto-alert/ticket cooldowns ────────────────────────────────────────────────
const lastAlertAt  = {};
const lastTicketAt = {};

// ── Helpers ───────────────────────────────────────────────────────────────────
const rand = (min, max) => Math.random() * (max - min) + min;
const fix  = (n, d = 2) => parseFloat(n.toFixed(d));

function nextLiveReading(machineId) {
  const s = liveState[machineId];
  const b = BASELINES[machineId];
  s.tick++;

  let status  = "running";
  let temp    = s.temp    + (b.temp    - s.temp)    * 0.02 + rand(-0.4,  0.4);
  let vib     = s.vib     + (b.vib     - s.vib)     * 0.02 + rand(-0.05, 0.05);
  let rpm     = s.rpm     + (b.rpm     - s.rpm)     * 0.02 + rand(-8,    8);
  let current = s.current + (b.current - s.current) * 0.02 + rand(-0.15, 0.15);

  if (machineId === "CNC_01") {
    const ramp = Math.min(s.tick / (5 * 60), 1);
    vib     += ramp * 0.004;
    temp    += ramp * 0.01;
    current += ramp * 0.005;
    if (vib > 3.5) status = "warning";
    if (vib > 5.5) status = "fault";
  }
  if (machineId === "CNC_02") {
    if (s.tick % 180 < 20) { temp += rand(5, 18); current += rand(1, 4); }
    if (temp > 95)  status = "warning";
    if (temp > 110) status = "fault";
  }
  if (machineId === "PUMP_03") {
    if (Math.random() < 0.04) { vib += rand(1.5, 5); current += rand(0.5, 2); }
    rpm -= 0.02;
    if (vib > 5 || rpm < 2800) status = "warning";
  }
  if (machineId === "CONVEYOR_04") {
    if (Math.random() < 0.005) { vib += rand(0.5, 1.5); status = "warning"; }
  }

  temp    = Math.max(20,  Math.min(130, temp));
  vib     = Math.max(0.1, Math.min(12,  vib));
  rpm     = Math.max(100, Math.min(4000, rpm));
  current = Math.max(1,   Math.min(30,  current));

  s.temp = temp; s.vib = vib; s.rpm = rpm; s.current = current;

  return {
    machine_id:     machineId,
    timestamp:      new Date().toISOString(),
    temperature_C:  fix(temp),
    vibration_mm_s: fix(vib),
    rpm:            fix(rpm, 0),
    current_A:      fix(current),
    status,
  };
}

function ingestReading(machineId, reading) {
  liveWindow[machineId].push(reading);
  if (liveWindow[machineId].length > 60) liveWindow[machineId].shift();

  const pred = engine.predict(machineId, liveWindow[machineId]);
  const now  = Date.now();

  if (pred.status !== "NORMAL") {
    const alertCooldown  = pred.status === "CRITICAL" ? 30_000 : 60_000;
    const ticketCooldown = 120_000;

    if (!lastAlertAt[machineId] || now - lastAlertAt[machineId] > alertCooldown) {
      lastAlertAt[machineId] = now;
      const alert = {
        id:           `ALERT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        machine_id:   machineId,
        reason:       pred.summary,
        severity:     pred.status === "CRITICAL" ? "critical" : "warning",
        risk_score:   pred.riskScore,
        triggered_at: new Date().toISOString(),
        reading,
      };
      alerts.unshift(alert);
      if (alerts.length > 200) alerts.pop();
      notify.emit("alert:new", alert);
      console.log(`🚨 [ALERT] ${machineId} | ${alert.severity.toUpperCase()} | Risk: ${pred.riskScore.toFixed(0)}%`);
    }

    if (pred.riskScore > 60 && (!lastTicketAt[machineId] || now - lastTicketAt[machineId] > ticketCooldown)) {
      lastTicketAt[machineId] = now;
      const priority = pred.riskScore > 80 ? "High" : "Medium";
      const ticket = {
        id:         `TKT-${Date.now().toString(36).toUpperCase().slice(-6)}`,
        machine_id: machineId,
        issue:      pred.primaryFailureMode || pred.summary.slice(0, 120),
        priority,
        status:     "open",
        created_at: new Date().toISOString(),
        risk_score: pred.riskScore,
        rul:        pred.rul,
      };
      tickets.unshift(ticket);
      if (tickets.length > 500) tickets.pop();
      notify.emit("ticket:new", ticket);
      console.log(`🎟️  [TICKET] ${ticket.id} | ${machineId} | ${priority} | ${ticket.issue}`);

      if (priority === "High") {
        notify.whatsapp(machineId, ticket, pred.riskScore, reading).catch(() => {});
      }
    }
  }

  return pred;
}

// ── SSE clients ───────────────────────────────────────────────────────────────
const sseClients      = new Map();
const globalSseClients = new Set();

function broadcastGlobal(eventName, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  globalSseClients.forEach(res => { try { res.write(payload); } catch (_) {} });
}

notify.on("alert:new",  a => broadcastGlobal("alert",  a));
notify.on("ticket:new", t => broadcastGlobal("ticket", t));

// ── Routes ────────────────────────────────────────────────────────────────────

app.get("/stream/:machine_id", (req, res) => {
  const { machine_id } = req.params;
  if (!MACHINES.includes(machine_id)) {
    return res.status(404).json({ error: `Unknown machine. Valid: ${MACHINES.join(", ")}` });
  }
  res.setHeader("Content-Type",  "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection",    "keep-alive");
  res.flushHeaders();
  res.write(`: connected to ${machine_id}\n\n`);

  if (!sseClients.has(machine_id)) sseClients.set(machine_id, new Set());
  sseClients.get(machine_id).add(res);

  const interval = setInterval(() => {
    const reading = nextLiveReading(machine_id);
    ingestReading(machine_id, reading);
    res.write(`data: ${JSON.stringify(reading)}\n\n`);
  }, 1000);

  req.on("close", () => {
    clearInterval(interval);
    sseClients.get(machine_id)?.delete(res);
  });
});

app.get("/events", (req, res) => {
  res.setHeader("Content-Type",  "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection",    "keep-alive");
  res.flushHeaders();
  res.write(": connected to global event stream\n\n");
  globalSseClients.add(res);
  req.on("close", () => globalSseClients.delete(res));
});

app.get("/history/:machine_id", (req, res) => {
  const { machine_id } = req.params;
  if (!MACHINES.includes(machine_id)) {
    return res.status(404).json({ error: `Unknown machine. Valid: ${MACHINES.join(", ")}` });
  }
  res.json({ machine_id, count: HISTORY[machine_id].length, readings: HISTORY[machine_id] });
});

app.get("/machines", (req, res) => {
  res.json({ machines: MACHINES, baselines: BASELINES });
});

app.post("/alert", async (req, res) => {
  const { machine_id, reason, reading, severity, risk_score } = req.body;
  if (!machine_id || !reason) {
    return res.status(400).json({ error: "machine_id and reason required." });
  }
  if (!MACHINES.includes(machine_id)) {
    return res.status(400).json({ error: `Unknown machine. Valid: ${MACHINES.join(", ")}` });
  }
  const alert = {
    id:           `ALERT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    machine_id,
    reason,
    reading:      reading || null,
    severity:     severity || (reading?.status === "fault" ? "critical" : "warning"),
    risk_score:   typeof risk_score === "number" ? risk_score : null,
    triggered_at: new Date().toISOString(),
  };
  alerts.unshift(alert);
  if (alerts.length > 200) alerts.pop();
  broadcastGlobal("alert", alert);

  if (alert.risk_score >= 0.6 || alert.severity === "critical") {
    const ticket = {
      id:         `TKT-${Date.now().toString(36).toUpperCase().slice(-6)}`,
      machine_id: alert.machine_id,
      issue:      alert.reason,
      priority:   alert.risk_score >= 0.8 ? "High" : "Medium",
      status:     "open",
      created_at: new Date().toISOString(),
    };
    notify.whatsapp(alert.machine_id, ticket, alert.risk_score ?? 0, alert.reading).catch(() => {});
  }

  res.status(201).json({ success: true, alert });
});

app.get("/alerts", (req, res) => {
  const limit = parseInt(req.query.limit || "50", 10);
  res.json({ count: alerts.length, alerts: alerts.slice(0, limit) });
});

app.post("/schedule-maintenance", async (req, res) => {
  const { machine_id, proposed_slot } = req.body;
  if (!machine_id) return res.status(400).json({ error: "machine_id required." });
  if (!MACHINES.includes(machine_id)) {
    return res.status(400).json({ error: `Unknown machine: ${machine_id}` });
  }

  const slot = proposed_slot || (() => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(6, 0, 0, 0);
    if (d.getDay() === 0) d.setDate(d.getDate() + 1);
    if (d.getDay() === 6) d.setDate(d.getDate() + 2);
    return d.toISOString();
  })();

  const booking = {
    id:         `MAINT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    machine_id, slot,
    booked_at:  new Date().toISOString(),
    technician: "Auto-assigned",
  };
  maintenances.push(booking);

  const ticket = {
    id:             `TKT-${Date.now().toString(36).toUpperCase().slice(-6)}`,
    maintenance_id: booking.id,
    machine_id,
    issue:          `Scheduled preventive maintenance for ${machine_id}`,
    priority:       "Medium",
    status:         "open",
    created_at:     new Date().toISOString(),
  };
  tickets.unshift(ticket);

  console.log(`🔧 [MAINTENANCE] ${booking.id} | ${machine_id} | slot: ${slot}`);
  console.log(`🎟️  [TICKET]      ${ticket.id} | ${machine_id}`);

  notify.email(booking, ticket).catch(() => {});
  broadcastGlobal("ticket", ticket);

  res.status(201).json({ success: true, booking, ticket });
});

app.get("/maintenances", (req, res) => {
  res.json({ count: maintenances.length, maintenances });
});

app.get("/tickets", (req, res) => {
  const limit = parseInt(req.query.limit || "100", 10);
  res.json({ count: tickets.length, tickets: tickets.slice(0, limit) });
});

app.post("/api/tickets", (req, res) => {
  const { machine_id, issue, priority } = req.body;
  if (!machine_id || !issue) {
    return res.status(400).json({ error: "machine_id and issue required." });
  }
  const ticket = {
    id:         `TKT-${Date.now().toString(36).toUpperCase().slice(-6)}`,
    machine_id, issue,
    priority:   priority || "Medium",
    status:     "open",
    created_at: new Date().toISOString(),
  };
  tickets.unshift(ticket);
  broadcastGlobal("ticket", ticket);
  res.status(201).json({ success: true, ticket });
});

app.patch("/api/tickets/:id", (req, res) => {
  const ticket = tickets.find(t => t.id === req.params.id);
  if (!ticket) return res.status(404).json({ error: "Ticket not found." });
  const { status } = req.body;
  if (!["open", "in-progress", "resolved"].includes(status)) {
    return res.status(400).json({ error: "Status must be open | in-progress | resolved" });
  }
  ticket.status = status;
  broadcastGlobal("ticket:update", ticket);
  res.json({ success: true, ticket });
});

app.get("/api/predictions/:machine_id", (req, res) => {
  const { machine_id } = req.params;
  if (!MACHINES.includes(machine_id)) {
    return res.status(404).json({ error: `Unknown machine. Valid: ${MACHINES.join(", ")}` });
  }
  const pred = engine.predict(machine_id, liveWindow[machine_id]);
  res.json(pred);
});

app.get("/api/predictions", (req, res) => {
  const results = {};
  for (const m of MACHINES) results[m] = engine.predict(m, liveWindow[m]);
  res.json(results);
});

app.get("/api/models", (req, res) => {
  res.json(engine.allModels());
});

app.get("/status", (req, res) => {
  res.json({
    uptime:         process.uptime(),
    machine_count:  MACHINES.length,
    alerts:         alerts.length,
    maintenances:   maintenances.length,
    tickets:        tickets.length,
    sse_clients:    [...sseClients.entries()].map(([m, s]) => ({ machine: m, clients: s.size })),
    global_clients: globalSseClients.size,
    notifications:  notify.status(),
    models:         engine.allModels(),
  });
});

app.get("/test-email", async (req, res) => {
  const result = await notify.email(
    { id: "TEST-000", machine_id: "CNC_01", slot: new Date(Date.now() + 86400000).toISOString(), technician: "Test Run" },
    { id: "TKT-TEST", issue: "Test notification — SMTP configured correctly", status: "open" }
  );
  res.json(result);
});

app.get("/test-whatsapp", async (req, res) => {
  const result = await notify.whatsapp(
    "CNC_01",
    { id: "TKT-TEST", issue: "Test alert — WhatsApp configured correctly", priority: "High" },
    85,
    null
  );
  res.json(result);
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  const hr = "═".repeat(56);
  console.log(`\n╔${hr}╗`);
  console.log(`║  🏭  PREDICTIQ — Predictive Maintenance Platform          ║`);
  console.log(`╠${hr}╣`);
  console.log(`║  Dashboard    →  http://localhost:${PORT}                    ║`);
  console.log(`║  SSE Stream   →  GET  /stream/{machine_id}              ║`);
  console.log(`║  History      →  GET  /history/{machine_id}             ║`);
  console.log(`║  Events       →  GET  /events  (global SSE)             ║`);
  console.log(`║  Predictions  →  GET  /api/predictions                  ║`);
  console.log(`║  Status       →  GET  /status                           ║`);
  console.log(`╠${hr}╣`);
  const ns = notify.status();
  console.log(`║  📱 WhatsApp: ${ns.whatsapp_twilio.padEnd(15)} | 📧 Email: ${ns.email.padEnd(20)}║`);
  console.log(`╚${hr}╝\n`);
});
