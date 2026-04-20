# Guardian Companion

A personalized AI-powered elder care platform that monitors health 24/7, learns individual patterns, detects problems before they become emergencies, and alerts family members and doctors automatically.

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Install Python dependencies
cd ml_backend
pip install fastapi uvicorn scikit-learn numpy joblib apscheduler requests python-dotenv torch

# 3. Seed demo data (first time only)
cd ..
node seed_demo.js

# 4. Train the baseline ML model (first time only)
cd ml_backend
python train_baseline.py
cd ..

# 5. Start all services
# Terminal 1 — Frontend + Express backend
npm run dev:all

# Terminal 2 — Health ML Service
cd ml_backend && python health_ml_service.py
```

Open **http://localhost:8080**

---

## Demo Accounts

Password for all: `demo1234`

| Role | Email | Dashboard |
|------|-------|-----------|
| Elder (patient) | pallab@demo.com | /dashboard |
| Caretaker (family) | suhas@demo.com | /dashboard/caretaker |
| Doctor | doctor@demo.com | /dashboard/caretaker |

---

## Architecture

```
Browser (React PWA)
    ├── Elder Dashboard — vitals, location, check-ins, medications
    └── Caretaker Dashboard — alert monitor, vitals, risk scores, reports

Express :3001 — Auth, API routes, WebSocket, Checkin_Engine worker
MySQL :3306   — All persistent data (20 tables)

Health ML Service :5051 — Anomaly detection, risk prediction, LSTM model
Location Service  :5050 — WiFi fingerprint room detection (existing)
```

---

## Services

| Service | Port | Start command |
|---------|------|---------------|
| Vite frontend | 8080 | `npm run dev` |
| Express backend | 3001 | `npm run server` |
| Health ML Service | 5051 | `npm run health-ml` |
| Location Service | 5050 | `npm run ml` |
| All at once | — | `npm run dev:all` + `python health_ml_service.py` |

---

## How It Works

### 1. Data Collection

Data comes from three sources:

- **Smartwatch (BLE)** — Web Bluetooth API connects to any standard smartwatch (Heart Rate Service UUID 0x180D). Streams HR every 1-5 seconds, downsampled to 1 reading/minute.
- **Google Fit (Android)** — OAuth 2.0, polls every 15 minutes for HR, steps, SpO2, sleep.
- **Manual entry** — BP, sugar, heartbeat entered on the Health & Vitals page.

All readings go to **IndexedDB first** (offline-safe), then sync to MySQL weekly or when 50,000 rows accumulate.

### 2. Location Detection (3 Layers)

| Layer | Method | Accuracy |
|-------|--------|----------|
| 1 | WiFi fingerprint (XGBoost) | Room-level |
| 2 | GPS (browser Geolocation API) | ~5 meters |
| 3 | IP geolocation (ip-api.com) | City-level |

The system always tries Layer 1 first. Falls back automatically.

To enable room-level detection at your home:
```bash
cd ml_backend
python collect_home_fingerprints.py   # walk room to room (~10 min)
python train_home_model.py            # trains in ~30 seconds
```

### 3. ML Models

Two models run in parallel per user:

**IsolationForest** (always available)
- Trained on 5,000 samples from AHA/WHO/CDC/NHANES elder health norms
- Features: HR, systolic BP, diastolic BP, SpO2, steps, hour of day, day of week
- Retrains daily at 00:30 on the user's own data

**LSTM Autoencoder** (activates after 7 days of data, requires PyTorch)
- Looks at 24-hour sequences, not individual readings
- Detects trends IsolationForest misses
- Blended 60% LSTM + 40% IsolationForest when available

**Learning mode:** no alerts for the first 3 days while the model learns the person's baseline.

**Regression guard:** if retraining produces a model >15% worse than the previous version, the old model is kept automatically.

### 4. Anomaly Detection

Every reading is scored by two checks:

1. **ML score** — IsolationForest + LSTM blend (0.0 to 1.0)
2. **Clinical rules** — hard thresholds always applied:
   - HR > personal mean + 3 SD → heart_rate_spike
   - HR < personal mean - 3 SD → heart_rate_drop
   - Systolic > 140 for 2 consecutive readings → bp_elevated
   - SpO2 < 92 → spo2_low (critical)
   - Too long in one room → location_anomaly
   - No movement → inactivity_prolonged

Score > 0.5 AND not in 10-minute cooldown → alert fires.

### 5. Alert System (4-Stage Pipeline)

```
DETECT → SOUND ALERT → AWAIT RESPONSE → ESCALATE
```

1. Alert detected → WebSocket pushes to caretaker dashboard instantly
2. Sound plays (Web Audio API, no files needed):
   - Fall → sharp descending square wave
   - Medication → soft rising chime
   - SOS → rapid 5-pulse alarm
   - Inactivity → slow triangle wave pulses
3. Countdown starts (default 30s, configurable 10-120s)
4. Elder sees "I'm OK" / "Emergency" buttons
5. No response → auto-escalates:
   - Telegram message to caretaker
   - Email via Nodemailer
   - SMS via Twilio (add credentials to `.env`)

### 6. Check-in Questions

Context-aware questions triggered by behavior, not a fixed schedule:

| Trigger | Question |
|---------|---------|
| Bathroom > 15 min | "You've been in Bathroom for 17 min — are you okay?" |
| HR spike | "Your heart rate seems elevated — are you feeling okay?" |
| No movement | "It looks like you haven't moved in a while — are you comfortable?" |
| 8-10pm daily | "How was your day today?" |
| Missed medication | "Did you take your Metformin? It was due at 08:00." |

Max 3 check-ins per hour. No response in 5 minutes → Telegram to caretaker.

Every response is analyzed for cognitive decline signals: response latency, word count, sentiment, lexical diversity.

### 7. Risk Prediction (Daily)

| Risk Category | How computed |
|--------------|-------------|
| Hypertension | Mean systolic BP trend |
| Arrhythmia | Heart rate variability |
| Hypoglycemia | Low step count |
| Fall risk | Poor sleep + gait analysis |
| Sleep disorder | Sleep duration variability |

Score > 0.75 → email the linked doctor.

### 8. NEWS2 Early Warning Score

Clinical standard used by hospitals. Computed from: respiratory rate, SpO2, systolic BP, heart rate, temperature, consciousness. Score 0-20. Shown on caretaker dashboard.

### 9. Gait Analysis

Phone accelerometer detects walking episodes and extracts:
- Step frequency
- Stride regularity
- Amplitude
- Asymmetry index

Fall risk score computed and stored. Declining stride regularity over 30 days → cognitive decline signal.

### 10. Voice Analysis

If opted in, records 15-20 seconds during check-ins. Extracts acoustic features client-side (raw audio never stored):
- F0 mean and standard deviation
- Speech rate
- Pause frequency
- Jitter

Declining speech rate + increasing pauses over 90 days → early dementia marker.

---

## Caretaker Dashboard Panels

1. **Alert Monitor** — 4 live channels, sound engine, escalation flow, alert log, metrics
2. **Current Location** — room name or GPS/IP fallback
3. **Active Alerts** — unacknowledged anomaly alerts
4. **Latest Vitals** — HR, BP, SpO2, steps
5. **Risk Predictions** — 5 category progress bars
6. **Recent Check-ins** — last 5 responses
7. **NEWS2 Score** — clinical deterioration gauge
8. **Social Isolation Score** — 0-100 gauge
9. **Cognitive Trend** — 7-day sparklines
10. **Medication Tracker** — today's taken/missed doses
11. **Weekly Report** — auto-generated, downloadable PDF
12. **Clinical Notes** — doctor-only annotations

---

## Adding Users

**Through the app:**
Go to `/signup` → choose role → fill in details.

**Via terminal:**
```bash
# Add a patient
node add_user.js --role elder --name "Ravi Kumar" --email ravi@test.com --password ravi1234

# Add their caretaker (links automatically)
node add_user.js --role caretaker --name "Priya" --email priya@test.com --password priya1234 --elder_email ravi@test.com

# Add their doctor
node add_user.js --role doctor --name "Dr. Sharma" --email dr@test.com --password doc1234 --elder_email ravi@test.com
```

---

## Environment Variables

Create `.env` in the project root:

```env
# Database
DB_HOST=localhost
DB_USER=root
DB_PASSWORD=your_password
DB_NAME=mydatabase1

# JWT
JWT_SECRET=your_secret_key

# Twilio SMS (optional — for SMS escalation)
TWILIO_ACCOUNT_SID=your_sid
TWILIO_AUTH_TOKEN=your_token
TWILIO_FROM=+1234567890

# Groq API (for LLM alert explanations)
GROQ_API_KEY=your_groq_key

# Google Fit OAuth (optional)
VITE_GOOGLE_CLIENT_ID=your_google_client_id
```

Create `.env` in `ml_backend/`:

```env
# AES-256 model encryption (optional — leave empty for dev)
# Generate: python -c "import secrets; print(secrets.token_hex(32))"
MODEL_ENCRYPTION_KEY=

HEALTH_ML_PORT=5051
```

---

## Testing Without Hardware

Run the live data simulator to send realistic health readings every 15 seconds:

```bash
cd ml_backend
python simulate_live.py --user_id 2 --name "Pallab" --interval 15
```

Use the **Simulate** buttons in the Alert Monitor panel to test each alert type.

---

## Monthly Baseline Retraining

Run once a month to improve the baseline model using real anonymized data from all users:

```bash
cd ml_backend
python retrain_baseline_monthly.py
```

Or set up a cron job: `0 3 1 * * python /path/to/retrain_baseline_monthly.py`

---

## Database Tables

| Table | Purpose |
|-------|---------|
| users | Auth, roles |
| health_readings | All vital sign readings |
| anomaly_alerts | ML-detected anomalies |
| checkin_responses | Elder's check-in answers |
| checkin_metrics | Cognitive decline tracking |
| model_versions | ML model version history |
| weekly_reports | Auto-generated reports |
| location_history | Location updates |
| user_integrations | OAuth tokens |
| caretaker_links | Elder ↔ caretaker relationships |
| clinical_notes | Doctor annotations |
| audit_log | All health data access |
| user_settings | Per-user config |
| news2_scores | NEWS2 clinical scores |
| medications | Medication schedules |
| medication_logs | Dose taken/missed history |
| gait_analyses | Gait feature extractions |
| isolation_scores | Weekly social isolation |
| voice_analyses | Acoustic feature extractions |
| alert_events | Alert panel event log |
| alert_settings | Per-elder alert configuration |

---

## Privacy & Security

- AES-256-GCM encryption on all personal ML model files
- JWT authentication (cryptographically verifiable)
- Role-based access control — caretakers only see linked elders
- Full audit log of all health data access
- Granular consent toggles per data type and source
- Voice analysis: raw audio deleted immediately after feature extraction
- Gait analysis: raw accelerometer data never sent to server

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React 18, TypeScript, Vite, Tailwind CSS, shadcn/ui, Framer Motion, Recharts |
| Backend | Express.js (Node.js), MySQL, WebSocket (ws), JWT |
| ML Service | Python, FastAPI, scikit-learn, PyTorch (LSTM), APScheduler |
| Location ML | Python, Flask, XGBoost |
| Notifications | Telegram Bot API, Nodemailer (Gmail), Twilio (SMS) |
| AI | Groq API (llama-3.1-8b-instant) |
| PWA | Service Worker, Web Push API, Background Sync |
| Device APIs | Web Bluetooth, DeviceMotion, MediaRecorder, Geolocation |

---

## Repository

**https://github.com/SUZUB/Elder-Care**
