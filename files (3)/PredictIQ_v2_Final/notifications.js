/**
 * PredictIQ — Notification Service
 * ==================================
 * Handles WhatsApp (Twilio & Meta Cloud), Email, and in-memory event bus.
 *
 * Usage:
 *   const notify = require('./notifications');
 *   await notify.whatsapp(machineId, ticket, riskScore);
 *   await notify.email(booking, ticket);
 *   notify.on('critical', handler);
 */

require("dotenv").config();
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
    to:    process.env.WHATSAPP_TO  || "",                       // e.g. whatsapp:+919876543210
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
    from:   process.env.MAIL_FROM   || "predictiq@example.com",
    to:     process.env.MAINTENANCE_EMAIL || "engineer@example.com",
  },
};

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
    `⚠️ *PREDICTIQ ALERT*\n` +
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
    log(`Twilio send failed: ${err.message}`, "error");
    return { sent: false, error: err.message };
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
async function whatsapp(machineId, ticket, riskScore, reading = null) {
  const message = buildWhatsAppMessage(machineId, ticket, riskScore, reading);
  log(`Sending WhatsApp alert for ${machineId} (risk ${riskScore.toFixed(0)}%)…`);

  // Prefer Twilio if configured
  if (hasTwilio()) return sendViaTwilio(message);
  if (hasMeta())   return sendViaMeta(message);

  // Neither configured — preview to console for demo
  log("No WhatsApp provider configured. DEMO message preview:", "warn");
  console.log("\n" + "─".repeat(50));
  console.log(message);
  console.log("─".repeat(50) + "\n");
  bus.emit("whatsapp:demo", { machineId, ticket, riskScore, message });
  return { demo: true, message };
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
  <h2 style="color:#00d97e;margin:0 0 16px">🏭 PredictIQ Maintenance Booking</h2>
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
  <p style="margin-top:16px;color:#64748b;font-size:12px">Sent by PredictIQ · Hack Malendau 2026</p>
</div>`;

    const info = await mailer.sendMail({
      from: CFG.smtp.from,
      to:   CFG.smtp.to,
      subject: `[PredictIQ] Maintenance ${booking.id} — ${booking.machine_id} @ ${slotFmt}`,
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
  return {
    whatsapp_twilio: hasTwilio() ? "configured" : "not_configured",
    whatsapp_meta:   hasMeta()   ? "configured" : "not_configured",
    email:           hasSmtp()   ? "configured" : "using_test_account",
  };
}

module.exports = { whatsapp, email, on, off, emit, status, buildWhatsAppMessage };
