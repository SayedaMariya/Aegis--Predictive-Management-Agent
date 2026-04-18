# 🏭 PredictIQ — Predictive Maintenance Platform
### Hack Malendau 2026 · Production-Grade Upgrade

---

## 🎯 What Was Built

A **real-time industrial predictive maintenance platform** that:
- Streams live sensor data from 4 machines via Server-Sent Events
- Scores risk (0–100%) using Z-score anomaly detection across 4 sensor channels
- Auto-generates priority maintenance tickets the instant a fault is detected
- Triggers WhatsApp alerts for HIGH priority events
- Renders a fully live dashboard with charts, gauges, and color-coded health cards

---

## 🏗️ Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                   PredictIQ Platform                        │
│                                                             │
│  ┌──────────────┐    SSE    ┌───────────────────────────┐   │
│  │  server.js   │ ────────▶ │  Browser Dashboard        │   │
│  │  (Express)   │           │  (Vanilla JS + Chart.js)  │   │
│  │              │◀──POST──  │                           │   │
│  │  /stream/*   │  alerts   │  • Device health cards    │   │
│  │  /history/*  │  tickets  │  • Real-time gauges       │   │
│  │  /alert      │  schedules│  • Sensor trend charts    │   │
│  │  /schedule-* │           │  • Alert + ticket panel   │   │
│  │  /api/*      │           │  • 7-day analytics view   │   │
│  └──────┬───────┘           └───────────────────────────┘   │
│         │                                                    │
│  ┌──────▼───────────────────────────────────────────────┐   │
│  │  agent.js (Background AI Agent)                      │   │
│  │  • Learns baselines from 7-day history               │   │
│  │  • Z-score + drift detection per sensor              │   │
│  │  • Compound anomaly amplification                    │   │
│  │  • Priority queue (highest risk first)               │   │
│  │  • Auto-schedules maintenance at risk ≥ 75%          │   │
│  └──────────────────────────────────────────────────────┘   │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐   │
│  │  generate-history.js                                 │   │
│  │  • 7-day synthetic sensor history (10,080 readings)  │   │
│  │  • Machine-specific failure patterns                 │   │
│  └──────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────┘
```

### API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/stream/:machine_id` | SSE live sensor feed (1 Hz) |
| GET | `/history/:machine_id` | 7-day historical readings |
| GET | `/machines` | Machine list + baselines |
| POST | `/alert` | Create alert |
| GET | `/alerts` | All alerts |
| POST | `/schedule-maintenance` | Book maintenance slot |
| GET | `/maintenances` | All booked maintenance |
| GET | `/tickets` | All tickets |
| POST | `/api/tickets` | Create ticket manually |
| PATCH | `/api/tickets/:id` | Update ticket status |
| GET | `/api/predictions/:machine_id` | Current risk prediction |
| GET | `/status` | Server health status |

### Machines & Failure Patterns

| Machine | Pattern | Triggers |
|---------|---------|---------|
| CNC_01 | Bearing wear (vib + temp ramp) | Vib > 3.5 → warning; > 5.5 → fault |
| CNC_02 | Thermal spikes every 3 min | Temp > 95 → warning; > 110 → fault |
| PUMP_03 | Cavitation bursts + RPM decline | Vib > 5 or RPM < 2800 → warning |
| CONVEYOR_04 | Mostly healthy, random spikes | Random vib spikes |

---

## ⚡ Quick Start

```bash
# 1. Clone / unzip the project
cd "Predictive Maintenance Agent"

# 2. Install dependencies
npm install

# 3. (Optional) Copy and configure environment
cp .env.example .env
# Edit .env with your SMTP/WhatsApp credentials

# 4. Start the server
node server.js

# 5. Open dashboard
open http://localhost:3000

# 6. (Optional) Run the AI agent in another terminal
node agent.js
```

The dashboard connects automatically to the SSE streams. No build step needed.

---

## 📱 WhatsApp Integration

The platform is pre-wired for WhatsApp alerts via **Twilio** or **Meta Cloud API**.

### Option A: Twilio WhatsApp (Recommended for Hackathon)

```bash
npm install twilio
```

```js
// In server.js or a notification.js module
const twilio = require('twilio');
const client = twilio(process.env.TWILIO_SID, process.env.TWILIO_TOKEN);

async function sendWhatsApp(to, message) {
  await client.messages.create({
    from: 'whatsapp:+14155238886', // Twilio Sandbox
    to:   `whatsapp:${to}`,        // e.g. whatsapp:+919876543210
    body: message
  });
}
```

Add to `.env`:
```
TWILIO_SID=ACxxxxxxxxxxxxxxxx
TWILIO_TOKEN=your_auth_token
WHATSAPP_TO=+919876543210
```

The message format sent on HIGH-priority tickets:
```
⚠️ ALERT: Device CNC_01 is at HIGH RISK of failure.
Issue: excessive vibration — possible bearing damage
Risk: 87%
Priority: HIGH
Ticket: TKT-ABC123
Time: 17/04/2026, 14:32:10
Action required immediately.
```

### Option B: Meta Cloud API

```bash
npm install axios
```

```js
const axios = require('axios');
async function sendMetaWhatsApp(to, message) {
  await axios.post(
    `https://graph.facebook.com/v18.0/${process.env.META_PHONE_ID}/messages`,
    { messaging_product: 'whatsapp', to, type: 'text', text: { body: message } },
    { headers: { Authorization: `Bearer ${process.env.META_TOKEN}` } }
  );
}
```

---

## 🎟️ Auto Ticket Generation Logic

```
Sensor reading arrives via SSE
         ↓
Risk Score computed (Z-score across 4 sensors)
         ↓
Risk > 75% OR status = 'fault'
         ↓
Auto-create HIGH priority ticket (if not already open for this machine)
         ↓
Store in tickets[] array + display instantly in dashboard
         ↓
Trigger WhatsApp alert
```

Ticket schema:
```json
{
  "id": "TKT-K4X9BZ",
  "machine_id": "CNC_01",
  "issue": "excessive vibration — possible bearing damage; high temperature",
  "priority": "High",
  "status": "open",
  "created_at": "2026-04-17T14:32:10.000Z"
}
```

---

## 🏆 Demo Flow for Judges (2 minutes)

1. **Open dashboard** → Show 4 machine health cards with live sensor values updating in real-time
2. **Point to CNC_01** → Explain the bearing-wear pattern — watch risk % climb on the gauge
3. **Wait 30–60 sec** → CNC_02 will spike (thermal event every 3 min) → alert appears in sidebar instantly
4. **Click Tickets tab** → Show auto-generated ticket with issue description and HIGH priority
5. **Click + Schedule Maintenance** → Book a slot for the faulting machine → confirm in Schedules view
6. **Click Analytics tab** → Show 7-day history chart, explain drift detection
7. **Mention WhatsApp** → "In production, that ticket just sent an alert to the engineer's phone"

---

## 🔧 Environment Variables

```env
# SMTP (for maintenance booking emails)
MAIL_HOST=smtp.example.com
MAIL_PORT=587
MAIL_SECURE=false
MAIL_USER=your-smtp-user
MAIL_PASS=your-smtp-password
MAIL_FROM=no-reply@predictiq.local
MAINTENANCE_EMAIL=engineer@yourcompany.com

# WhatsApp via Twilio
TWILIO_SID=ACxxxxxxxxxxxxxxxx
TWILIO_TOKEN=your_auth_token
WHATSAPP_TO=+919876543210

# Server
PORT=3000
```

---

## 📦 Tech Stack

| Layer | Technology |
|-------|-----------|
| Backend | Node.js + Express 5 |
| Real-time | Server-Sent Events (SSE) |
| Frontend | Vanilla JS + Chart.js 4 |
| Fonts | JetBrains Mono + Syne |
| Email | Nodemailer |
| WhatsApp | Twilio / Meta Cloud API |
| ML Model | In-process Z-score anomaly detection |

No build tools, no React bundler — opens in browser instantly from `node server.js`.

---

Built for **Hack Malendau 2026** · Real-time · Smart · Impactful
