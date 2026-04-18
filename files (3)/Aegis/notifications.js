/**
 * Aegis — Notification Service
 * ==================================
 * Handles WhatsApp (Twilio & Meta Cloud), Email, and in-memory event bus.
 *
 * Usage:
 *   const notify = require('./notifications');
 *   await notify.whatsapp(machineId, ticket, riskScore);
 *   await notify.email(booking, ticket);
 *   notify.on('critical', handler);
 */

require("dotenv").config({ override: true });
const nodemailer = require("nodemailer");
const EventEmitter = require("events");

// ── Internal Event Bus ────────────────────────────────────────────────────────
const bus = new EventEmitter();
bus.setMaxListeners(20);

// ── Config ────────────────────────────────────────────────────────────────────
const CFG = {
  // WhatsApp via Twilio
  twilio: {
    sid:   process.env.TWILIO_SID   || "",
    token: process.env.TWILIO_TOKEN || "",
    from:  process.env.TWILIO_FROM  || "whatsapp:+14155238886", // Twilio sandbox
    to:    process.env.WHATSAPP_TO  || "whatsapp:+917795247549",
  },
  // WhatsApp via Meta Cloud API
  meta: {
    phoneId: process.env.META_PHONE_ID || "",
    token:   process.env.META_TOKEN    || "",
    to:      process.env.WHATSAPP_TO   || "",
  },
  // SMTP email
  smtp: {
    host:   process.env.MAIL_HOST   || "",
    port:   parseInt(process.env.MAIL_PORT || "587", 10),
    secure: process.env.MAIL_SECURE === "true",
    user:   process.env.MAIL_USER   || "",
    pass:   process.env.MAIL_PASS   || "",
    from:   process.env.MAIL_FROM   || "aegis@example.com",
    to:     process.env.MAINTENANCE_EMAIL || "engineer@example.com",
  },
};

let twilioRateLimited = false;
const WHATSAPP_QUEUE_INTERVAL_MS = parseInt(process.env.WHATSAPP_QUEUE_INTERVAL_MS || "25000", 10);
const WHATSAPP_RETRY_INTERVAL_MS = parseInt(process.env.WHATSAPP_RETRY_INTERVAL_MS || "8000", 10);

const whatsappQueue = [];
let queueProcessing = false;
let lastWhatsappSentAt = 0;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function queueStatus() {
  return {
    queueLength: whatsappQueue.length,
    lastWhatsappSentAt,
    twilioRateLimited,
  };
}

function enqueueWhatsapp(task) {
  const existing = whatsappQueue.find(q => q.ticket?.id === task.ticket?.id && q.machineId === task.machineId);
  if (existing) {
    existing.priority = Math.max(existing.priority, task.priority);
    return queueStatus();
  }

  whatsappQueue.push({
    ...task,
    attempts: 0,
    queuedAt: Date.now(),
  });
  whatsappQueue.sort((a, b) => (b.priority - a.priority) || (a.queuedAt - b.queuedAt));
  processWhatsappQueue().catch(err => log(`Queue processor failed: ${err.message}`, 'error'));
  return queueStatus();
}

function isTransientWhatsappError(message) {
  return typeof message === 'string' && (
    message.toLowerCase().includes('timeout') ||
    message.toLowerCase().includes('tempor') ||
    message.toLowerCase().includes('rate limit') ||
    message.toLowerCase().includes('network')
  );
}

async function processWhatsappQueue() {
  if (queueProcessing) return;
  queueProcessing = true;
  try {
    while (whatsappQueue.length > 0) {
      const now = Date.now();
      const wait = WHATSAPP_QUEUE_INTERVAL_MS - (now - lastWhatsappSentAt);
      if (wait > 0) await sleep(wait);

      const task = whatsappQueue.shift();
      const result = await sendWhatsappTask(task);
      task.attempts += 1;

      if (result.sent || result.demo || result.skipped) {
        lastWhatsappSentAt = Date.now();
      } else if (task.attempts < 3 && isTransientWhatsappError(result.error)) {
        log(`Transient WhatsApp failure, retrying ${task.machineId} in ${WHATSAPP_RETRY_INTERVAL_MS / 1000}s`, 'warn');
        await sleep(WHATSAPP_RETRY_INTERVAL_MS);
        whatsappQueue.unshift(task);
      } else {
        log(`WhatsApp task failed permanently: ${result.error || 'unknown error'}`, 'error');
      }
    }
  } finally {
    queueProcessing = false;
  }
}

function hasTwilio()  { return !!(CFG.twilio.sid && CFG.twilio.token && CFG.twilio.to); }
function hasMeta()    { return !!(CFG.meta.phoneId && CFG.meta.token && CFG.meta.to); }
function hasSmtp()    { return !!(CFG.smtp.host && CFG.smtp.user && CFG.smtp.pass); }

// ── Log helper ────────────────────────────────────────────────────────────────
function log(msg, level = "info") {
  const ts  = new Date().toISOString().slice(11, 19);
  const pfx = { info: "ℹ️ ", warn: "⚠️ ", error: "❌", ok: "✅" }[level] || "  ";
  console.log(`[${ts}] [notify] ${pfx} ${msg}`);
}

// ── WhatsApp message builder ──────────────────────────────────────────────────
function buildWhatsAppMessage(machineId, ticket, riskScore, reading) {
  const ts = new Date().toLocaleString("en-IN", {
    day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const sensors = reading
    ? `Temp: ${reading.temperature_C}°C | Vib: ${reading.vibration_mm_s}mm/s | RPM: ${reading.rpm} | Current: ${reading.current_A}A`
    : "Sensor data unavailable";

  return (
    `⚠️ *AEGIS ALERT*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `🏭 *Device:* ${machineId}\n` +
    `🔴 *Risk Score:* ${riskScore.toFixed(0)}%\n` +
    `🎟️ *Ticket:* ${ticket.id}\n` +
    `🔧 *Issue:* ${ticket.issue}\n` +
    `🚨 *Priority:* ${ticket.priority.toUpperCase()}\n` +
    `📊 *Sensors:* ${sensors}\n` +
    `🕐 *Time:* ${ts}\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `Action required immediately.`
  );
}

// ── Twilio WhatsApp ───────────────────────────────────────────────────────────
async function sendViaTwilio(message) {
  if (!hasTwilio()) {
    log("Twilio not configured — WhatsApp alert skipped (set TWILIO_SID, TWILIO_TOKEN, WHATSAPP_TO)", "warn");
    return { skipped: true, reason: "not_configured" };
  }
  if (twilioRateLimited) {
    log("Twilio daily limit already reached — skipping WhatsApp send", "warn");
    return { skipped: true, reason: "rate_limited" };
  }
  try {
    // Dynamic import so the module doesn't crash if twilio isn't installed
    let twilio;
    try { twilio = require("twilio"); }
    catch { log("twilio npm package not installed. Run: npm install twilio", "warn"); return { skipped: true, reason: "no_package" }; }

    const client = twilio(CFG.twilio.sid, CFG.twilio.token);
    const info = await client.messages.create({
      from: CFG.twilio.from,
      to:   CFG.twilio.to.startsWith("whatsapp:") ? CFG.twilio.to : `whatsapp:${CFG.twilio.to}`,
      body: message,
    });
    log(`WhatsApp sent via Twilio → SID: ${info.sid}`, "ok");
    return { sent: true, sid: info.sid };
  } catch (err) {
    const msg = err.message || String(err);
    if (msg.includes("exceeded the 50 daily messages limit") || msg.toLowerCase().includes("rate limit")) {
      twilioRateLimited = true;
      log("Twilio daily message limit reached — further WhatsApp sends will be skipped until quota resets", "warn");
      return { sent: false, error: msg, rateLimited: true };
    }
    log(`Twilio send failed: ${msg}`, "error");
    return { sent: false, error: msg };
  }
}

// ── Meta Cloud API WhatsApp ───────────────────────────────────────────────────
async function sendViaMeta(message) {
  if (!hasMeta()) {
    log("Meta Cloud API not configured — skipped (set META_PHONE_ID, META_TOKEN, WHATSAPP_TO)", "warn");
    return { skipped: true, reason: "not_configured" };
  }
  try {
    const fetch = (...a) => import("node-fetch").then(m => m.default(...a));
    const res = await fetch(
      `https://graph.facebook.com/v18.0/${CFG.meta.phoneId}/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type":  "application/json",
          "Authorization": `Bearer ${CFG.meta.token}`,
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to:   CFG.meta.to,
          type: "text",
          text: { body: message },
        }),
      }
    );
    const data = await res.json();
    if (!res.ok) throw new Error(JSON.stringify(data));
    log(`WhatsApp sent via Meta → ID: ${data.messages?.[0]?.id}`, "ok");
    return { sent: true, messageId: data.messages?.[0]?.id };
  } catch (err) {
    log(`Meta send failed: ${err.message}`, "error");
    return { sent: false, error: err.message };
  }
}

// ── Main WhatsApp dispatcher ──────────────────────────────────────────────────
/**
 * Send a WhatsApp alert. Tries Twilio first, then Meta Cloud, then logs only.
 * @param {string} machineId
 * @param {object} ticket   { id, issue, priority }
 * @param {number} riskScore  0–100
 * @param {object} [reading]  latest sensor reading
 */
async function sendWhatsappTask(task) {
  const { machineId, ticket, riskScore, reading, message } = task;
  const payload = message || buildWhatsAppMessage(machineId, ticket, riskScore, reading);
  log(`Sending WhatsApp alert for ${machineId} (risk ${riskScore?.toFixed?.(0) ?? 'N/A'}%)…`);

  if (hasTwilio()) {
    const result = await sendViaTwilio(payload);
    if (result.sent) return result;
    if (result.rateLimited) {
      log('Twilio is rate-limited. Trying Meta Cloud fallback if configured.', 'warn');
      if (hasMeta()) return sendViaMeta(payload);
      return result;
    }
    if (hasMeta()) {
      log('Twilio send failed. Trying Meta Cloud fallback.', 'warn');
      return sendViaMeta(payload);
    }
    return result;
  }

  if (hasMeta()) return sendViaMeta(payload);

  log('No WhatsApp provider configured. DEMO message preview:', 'warn');
  console.log('\n' + '─'.repeat(50));
  console.log(payload);
  console.log('─'.repeat(50) + '\n');
  bus.emit('whatsapp:demo', { machineId, ticket, riskScore, message: payload });
  return { demo: true, message: payload };
}

async function whatsapp(machineId, ticket, riskScore, reading = null, options = {}) {
  const message = buildWhatsAppMessage(machineId, ticket, riskScore, reading);
  if (options.immediate) {
    return sendWhatsappTask({ machineId, ticket, riskScore, reading, message, attempts: 0 });
  }
  return enqueueWhatsapp({ machineId, ticket, riskScore, reading, message, priority: riskScore ?? 0 });
}

// ── Email (nodemailer) ────────────────────────────────────────────────────────
let _mailer = null;
let _mailerReady = false;

async function getMailer() {
  if (_mailerReady && _mailer) return _mailer;
  if (hasSmtp()) {
    _mailer = nodemailer.createTransport({
      host: CFG.smtp.host, port: CFG.smtp.port, secure: CFG.smtp.secure,
      auth: { user: CFG.smtp.user, pass: CFG.smtp.pass },
    });
  } else {
    const acc = await nodemailer.createTestAccount();
    _mailer = nodemailer.createTransport({
      host: acc.smtp.host, port: acc.smtp.port, secure: acc.smtp.secure,
      auth: { user: acc.user, pass: acc.pass },
    });
    log("Using Ethereal test SMTP (no MAIL_HOST set)", "warn");
  }
  _mailerReady = true;
  return _mailer;
}

/**
 * Send maintenance booking email.
 * @param {object} booking  { id, machine_id, slot, technician }
 * @param {object} [ticket] { id, issue, status }
 */
async function email(booking, ticket = null) {
  try {
    const mailer = await getMailer();
    const slotFmt = new Date(booking.slot).toLocaleString("en-IN", {
      weekday: "short", day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    });

    const html = `
<div style="font-family:monospace;max-width:520px;background:#0a0d12;color:#cbd5e1;padding:24px;border-radius:8px;border:1px solid #1c2332">
  <h2 style="color:#00d97e;margin:0 0 16px">🏭 Aegis Maintenance Booking</h2>
  <table style="width:100%;border-collapse:collapse">
    <tr><td style="color:#64748b;padding:4px 0">Booking ID</td><td style="color:#fff">${booking.id}</td></tr>
    <tr><td style="color:#64748b;padding:4px 0">Machine</td><td style="color:#fff">${booking.machine_id}</td></tr>
    <tr><td style="color:#64748b;padding:4px 0">Scheduled Slot</td><td style="color:#fbbf24">${slotFmt}</td></tr>
    <tr><td style="color:#64748b;padding:4px 0">Technician</td><td style="color:#fff">${booking.technician}</td></tr>
    ${ticket ? `
    <tr><td colspan="2" style="padding-top:12px;color:#00d97e">Linked Ticket</td></tr>
    <tr><td style="color:#64748b;padding:4px 0">Ticket ID</td><td style="color:#fff">${ticket.id}</td></tr>
    <tr><td style="color:#64748b;padding:4px 0">Issue</td><td style="color:#fff">${ticket.issue}</td></tr>
    <tr><td style="color:#64748b;padding:4px 0">Status</td><td style="color:#a78bfa">${ticket.status}</td></tr>
    ` : ""}
  </table>
  <p style="margin-top:16px;color:#64748b;font-size:12px">Sent by Aegis · Hack Malendau 2026</p>
</div>`;

    const info = await mailer.sendMail({
      from: CFG.smtp.from,
      to:   CFG.smtp.to,
      subject: `[Aegis] Maintenance ${booking.id} — ${booking.machine_id} @ ${slotFmt}`,
      text:  `Maintenance booked for ${booking.machine_id}.\nSlot: ${slotFmt}\nBooking: ${booking.id}\n${ticket ? `Ticket: ${ticket.id} — ${ticket.issue}` : ""}`,
      html,
    });

    const preview = nodemailer.getTestMessageUrl(info);
    log(`Email sent: ${info.messageId}${preview ? ` | Preview: ${preview}` : ""}`, "ok");
    return { sent: true, messageId: info.messageId, previewUrl: preview || null };
  } catch (err) {
    log(`Email failed: ${err.message}`, "error");
    return { sent: false, error: err.message };
  }
}

// ── Event Bus helpers ─────────────────────────────────────────────────────────
function on(event, handler)  { bus.on(event, handler); }
function off(event, handler) { bus.off(event, handler); }
function emit(event, data)   { bus.emit(event, data); }

// ── Health check ──────────────────────────────────────────────────────────────
function status() {
  const queue = queueStatus();
  return {
    whatsapp_twilio: hasTwilio() ? "configured" : "not_configured",
    whatsapp_meta:   hasMeta()   ? "configured" : "not_configured",
    email:           hasSmtp()   ? "configured" : "using_test_account",
    queue_length:    queue.queueLength,
    last_whatsapp_sent_at: queue.lastWhatsappSentAt,
    daily_whatsapp_count: queue.dailyWhatsappCount,
    daily_whatsapp_limit: queue.dailyWhatsappLimit,
    twilio_rate_limited:  queue.twilioRateLimited,
  };
}

module.exports = { whatsapp, email, on, off, emit, status, buildWhatsAppMessage };
