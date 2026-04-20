/**
 * seed_demo.js — Seeds the database with a demo elder user and 30 days of
 * realistic health readings so the app works immediately without a real device.
 *
 * Run: node seed_demo.js
 */
import mysql from "mysql2/promise";
import bcrypt from "bcryptjs";

const DB_CONFIG = {
  host: process.env.DB_HOST || "localhost",
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "password",
  database: process.env.DB_NAME || "mydatabase1",
};

// ── Demo users ────────────────────────────────────────────────────────────
const DEMO_ELDER = {
  name: "Pallab Kumar",
  email: "pallab@demo.com",
  password: "demo1234",
  role: "elder",
};

const DEMO_CARETAKER = {
  name: "Suhas (Caretaker)",
  email: "suhas@demo.com",
  password: "demo1234",
  role: "caretaker",
};

const DEMO_DOCTOR = {
  name: "Dr. Meera Nair",
  email: "doctor@demo.com",
  password: "demo1234",
  role: "doctor",
};

// ── Realistic 30-day health data generator ───────────────────────────────
function generateHealthReadings(userId, days = 30) {
  const readings = [];
  const now = new Date();

  // Baseline values for this elder (slightly elevated BP — common in elderly)
  const base = {
    heart_rate: 74,
    blood_pressure_systolic: 132,
    blood_pressure_diastolic: 84,
    spo2: 97.2,
    steps: 4200,
    sleep_minutes: 410,
  };

  for (let d = days; d >= 0; d--) {
    const date = new Date(now);
    date.setDate(date.getDate() - d);

    // Add realistic daily variation + slow trend (BP slightly improving)
    const trend = d / days; // 1.0 at start, 0.0 today
    const dayNoise = () => (Math.random() - 0.5) * 2;

    // Morning readings (8am)
    const morning = new Date(date);
    morning.setHours(8, Math.floor(Math.random() * 30), 0, 0);

    readings.push({
      user_id: userId, source: "manual", metric: "heart_rate",
      value: Math.round(base.heart_rate + dayNoise() * 5 + trend * 4),
      unit: "bpm", recorded_at: morning.toISOString().slice(0, 19),
    });
    readings.push({
      user_id: userId, source: "manual", metric: "blood_pressure_systolic",
      value: Math.round(base.blood_pressure_systolic + dayNoise() * 6 + trend * 8),
      unit: "mmHg", recorded_at: morning.toISOString().slice(0, 19),
    });
    readings.push({
      user_id: userId, source: "manual", metric: "blood_pressure_diastolic",
      value: Math.round(base.blood_pressure_diastolic + dayNoise() * 4 + trend * 4),
      unit: "mmHg", recorded_at: morning.toISOString().slice(0, 19),
    });
    readings.push({
      user_id: userId, source: "manual", metric: "spo2",
      value: parseFloat((base.spo2 + dayNoise() * 0.5).toFixed(1)),
      unit: "%", recorded_at: morning.toISOString().slice(0, 19),
    });

    // Evening readings (7pm)
    const evening = new Date(date);
    evening.setHours(19, Math.floor(Math.random() * 30), 0, 0);

    readings.push({
      user_id: userId, source: "manual", metric: "steps",
      value: Math.round(base.steps + dayNoise() * 800 + (Math.random() > 0.7 ? 1500 : 0)),
      unit: "steps", recorded_at: evening.toISOString().slice(0, 19),
    });
    readings.push({
      user_id: userId, source: "manual", metric: "heart_rate",
      value: Math.round(base.heart_rate + dayNoise() * 6 + 3), // slightly higher in evening
      unit: "bpm", recorded_at: evening.toISOString().slice(0, 19),
    });

    // Night sleep (next morning)
    const sleep = new Date(date);
    sleep.setHours(6, 0, 0, 0);
    readings.push({
      user_id: userId, source: "manual", metric: "sleep_minutes",
      value: Math.round(base.sleep_minutes + dayNoise() * 40),
      unit: "min", recorded_at: sleep.toISOString().slice(0, 19),
    });
  }

  return readings;
}

async function seed() {
  const pool = await mysql.createPool({ ...DB_CONFIG, connectionLimit: 5 });
  console.log("🌱 Seeding demo data...\n");

  // ── Create users ────────────────────────────────────────────────────────
  const userIds = {};
  for (const user of [DEMO_ELDER, DEMO_CARETAKER, DEMO_DOCTOR]) {
    const [existing] = await pool.query("SELECT id FROM users WHERE email = ?", [user.email]);
    if (existing.length > 0) {
      userIds[user.role] = existing[0].id;
      console.log(`  ℹ️  User ${user.email} already exists (id=${existing[0].id})`);
      // Update role in case it wasn't set
      await pool.query("UPDATE users SET role = ? WHERE email = ?", [user.role, user.email]);
      continue;
    }
    const hash = await bcrypt.hash(user.password, 10);
    const [result] = await pool.query(
      "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)",
      [user.name, user.email, hash, user.role]
    );
    userIds[user.role] = result.insertId;
    console.log(`  ✅ Created ${user.role}: ${user.email} (id=${result.insertId})`);
  }

  const elderId = userIds["elder"];
  const caretakerId = userIds["caretaker"];
  const doctorId = userIds["doctor"];

  // ── Link caretaker and doctor to elder ──────────────────────────────────
  for (const [cId, role] of [[caretakerId, "caretaker"], [doctorId, "doctor"]]) {
    const [existing] = await pool.query(
      "SELECT id FROM caretaker_links WHERE caretaker_user_id = ? AND elder_user_id = ?",
      [cId, elderId]
    );
    if (!existing.length) {
      await pool.query(
        "INSERT INTO caretaker_links (caretaker_user_id, elder_user_id, role) VALUES (?, ?, ?)",
        [cId, elderId, role]
      );
      console.log(`  ✅ Linked ${role} (id=${cId}) → elder (id=${elderId})`);
    }
  }

  // ── User settings for elder ─────────────────────────────────────────────
  await pool.query(`
    INSERT INTO user_settings (user_id, sync_interval_days, home_latitude, home_longitude, role)
    VALUES (?, 7, 13.0827, 80.2707, 'elder')
    ON DUPLICATE KEY UPDATE home_latitude=13.0827, home_longitude=80.2707
  `, [elderId]);
  console.log(`  ✅ User settings set (home: Chennai, India)`);

  // ── Seed 30 days of health readings ────────────────────────────────────
  const [existingReadings] = await pool.query(
    "SELECT COUNT(*) as cnt FROM health_readings WHERE user_id = ?", [elderId]
  );
  if (existingReadings[0].cnt > 0) {
    console.log(`  ℹ️  Health readings already exist (${existingReadings[0].cnt} rows) — skipping`);
  } else {
    const readings = generateHealthReadings(elderId, 30);
    const values = readings.map(r => [r.user_id, r.source, r.metric, r.value, r.unit, r.recorded_at]);
    await pool.query(
      "INSERT INTO health_readings (user_id, source, metric, value, unit, recorded_at) VALUES ?",
      [values]
    );
    console.log(`  ✅ Inserted ${readings.length} health readings (30 days)`);
  }

  // ── Seed a sample anomaly alert ─────────────────────────────────────────
  const [existingAlerts] = await pool.query(
    "SELECT COUNT(*) as cnt FROM anomaly_alerts WHERE user_id = ?", [elderId]
  );
  if (existingAlerts[0].cnt === 0) {
    await pool.query(
      "INSERT INTO anomaly_alerts (user_id, type, severity, value, threshold) VALUES (?, ?, ?, ?, ?)",
      [elderId, "bp_elevated", "medium", 142, 140]
    );
    console.log(`  ✅ Added sample anomaly alert (bp_elevated)`);
  }

  // ── Seed sample check-in responses ─────────────────────────────────────
  const [existingCheckins] = await pool.query(
    "SELECT COUNT(*) as cnt FROM checkin_responses WHERE user_id = ?", [elderId]
  );
  if (existingCheckins[0].cnt === 0) {
    const checkins = [
      [elderId, "How are you feeling right now?", "Feeling good, had a nice walk", "heart_rate_spike"],
      [elderId, "How was your day today?", "Good day, took my medications on time", "end_of_day"],
      [elderId, "You've been in the same place for a while — is everything alright?", "I'm okay, just reading", "location_anomaly"],
    ];
    for (const c of checkins) {
      await pool.query(
        "INSERT INTO checkin_responses (user_id, prompt, response, trigger_type, responded_at) VALUES (?, ?, ?, ?, NOW())",
        c
      );
    }
    console.log(`  ✅ Added 3 sample check-in responses`);
  }

  // ── Seed a weekly report ────────────────────────────────────────────────
  const [existingReports] = await pool.query(
    "SELECT COUNT(*) as cnt FROM weekly_reports WHERE user_id = ?", [elderId]
  );
  if (existingReports[0].cnt === 0) {
    const report = {
      user_id: elderId,
      week_start: new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10),
      vitals_summary: {
        heart_rate: { mean: 74.2, min: 66, max: 84, count: 14 },
        blood_pressure_systolic: { mean: 131.4, min: 122, max: 142, count: 14 },
        blood_pressure_diastolic: { mean: 83.1, min: 76, max: 91, count: 14 },
        spo2: { mean: 97.1, min: 96.2, max: 98.0, count: 14 },
        steps: { mean: 4350, min: 2100, max: 6800, count: 7 },
        sleep_minutes: { mean: 408, min: 360, max: 450, count: 7 },
      },
      anomaly_counts: { bp_elevated: 1 },
      checkin_compliance: "100%",
      status: "normal",
      total_readings: 49,
    };
    await pool.query(
      "INSERT INTO weekly_reports (user_id, week_start, report_json) VALUES (?, ?, ?)",
      [elderId, report.week_start, JSON.stringify(report)]
    );
    console.log(`  ✅ Added sample weekly report`);
  }

  await pool.end();

  console.log(`
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✅ DEMO SEED COMPLETE

Demo accounts (password for all: demo1234):
  Elder:     pallab@demo.com     → /dashboard
  Caretaker: suhas@demo.com      → /dashboard/caretaker
  Doctor:    doctor@demo.com     → /dashboard/caretaker

Elder ID: ${elderId}
Add this to your browser localStorage to link the caretaker view:
  localStorage.setItem('linkedElderId', '${elderId}')
  localStorage.setItem('authUserId', '${caretakerId}')  ← for caretaker login
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`);
}

seed().catch(console.error);
