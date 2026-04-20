import express from "express";
import cors from "cors";
import nodemailer from "nodemailer";
import mysql from "mysql2/promise";
import bcrypt from "bcryptjs";
import { randomBytes, createHash } from "crypto";
import { Worker } from "worker_threads";
import { writeFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { createServer } from "http";
import { WebSocketServer } from "ws";
import jwt from "jsonwebtoken";

const JWT_SECRET = process.env.JWT_SECRET || randomBytes(32).toString("hex");

const app = express();
app.use(cors());
app.use(express.json());

// ── HTTP + WebSocket server ───────────────────────────────────────────────
const httpServer = createServer(app);
const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

// userId -> Set<WebSocket>
const wsClients = new Map();

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, "http://localhost");
  const token = url.searchParams.get("token");
  let userId = null;
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    userId = String(decoded.id);
  } catch {
    ws.close(1008, "Invalid token");
    return;
  }
  if (!wsClients.has(userId)) wsClients.set(userId, new Set());
  wsClients.get(userId).add(ws);
  ws.on("close", () => {
    wsClients.get(userId)?.delete(ws);
  });
  ws.send(JSON.stringify({ type: "connected", userId }));
});

// Broadcast to all WebSocket clients for a user
const broadcastToUser = (userId, payload) => {
  const clients = wsClients.get(String(userId));
  if (!clients) return;
  const msg = JSON.stringify(payload);
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(msg);
  }
};

// ── Audit log helper ──────────────────────────────────────────────────────
const auditLog = async (accessorId, targetId, action, resource) => {
  try {
    await authDbPool.query(
      "INSERT INTO audit_log (accessor_user_id, target_user_id, action, resource) VALUES (?, ?, ?, ?)",
      [accessorId, targetId, action, resource]
    );
  } catch (e) { /* non-blocking */ }
};

// ── RBAC middleware ───────────────────────────────────────────────────────
const requireRole = (...roles) => async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    const token = authHeader.slice(7);
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!roles.includes(decoded.role)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    req.userRole = decoded.role;
    req.userId = String(decoded.id);
    next();
  } catch (e) {
    res.status(401).json({ error: "Invalid or expired token" });
  }
};

const DB_CONFIG = {
  host: process.env.DB_HOST || "localhost",
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "password",
};

const DB_NAME = process.env.DB_NAME || "mydatabase1";
const HEALTH_ML_BASE = process.env.HEALTH_ML_BASE || "http://localhost:5051";
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
let authDbPool;

const initializeDatabase = async () => {
  const bootstrapConnection = await mysql.createConnection(DB_CONFIG);
  await bootstrapConnection.query(`CREATE DATABASE IF NOT EXISTS ${DB_NAME}`);
  await bootstrapConnection.end();

  authDbPool = mysql.createPool({
    ...DB_CONFIG,
    database: DB_NAME,
    connectionLimit: 10,
  });

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      email VARCHAR(190) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Add role column to users table (ignore error if already exists)
  try {
    await authDbPool.query(`ALTER TABLE users ADD COLUMN role ENUM('elder','caretaker','doctor') DEFAULT 'elder'`);
  } catch (e) {
    // Column already exists, ignore
  }

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS health_readings (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      source ENUM('google_fit','healthkit','ble','manual') NOT NULL,
      metric VARCHAR(60) NOT NULL,
      value DECIMAL(10,4) NOT NULL,
      unit VARCHAR(20) NOT NULL,
      recorded_at DATETIME NOT NULL,
      synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user_metric_time (user_id, metric, recorded_at)
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS anomaly_alerts (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      type VARCHAR(60) NOT NULL,
      severity ENUM('low','medium','high','critical') NOT NULL,
      value DECIMAL(10,4),
      threshold DECIMAL(10,4),
      acknowledged_at DATETIME DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user_unacked (user_id, acknowledged_at)
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS checkin_responses (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      prompt TEXT NOT NULL,
      response TEXT,
      trigger_type VARCHAR(60) NOT NULL,
      responded_at DATETIME DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS model_versions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      version INT NOT NULL,
      trained_at DATETIME NOT NULL,
      sample_count INT NOT NULL,
      f1_score DECIMAL(5,4) NOT NULL,
      is_active TINYINT(1) DEFAULT 1
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS weekly_reports (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      week_start DATE NOT NULL,
      report_json LONGTEXT NOT NULL,
      generated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS location_history (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      layer ENUM('wifi_fingerprint','gps','ip_geolocation') NOT NULL,
      source VARCHAR(60),
      room VARCHAR(120),
      latitude DECIMAL(10,7),
      longitude DECIMAL(10,7),
      accuracy VARCHAR(30),
      recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user_time (user_id, recorded_at)
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS user_integrations (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL UNIQUE,
      google_fit_refresh_token_enc TEXT,
      healthkit_enabled TINYINT(1) DEFAULT 0,
      ble_device_ids JSON,
      consent_json JSON,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS caretaker_links (
      id INT AUTO_INCREMENT PRIMARY KEY,
      caretaker_user_id INT NOT NULL,
      elder_user_id INT NOT NULL,
      role ENUM('caretaker','doctor') NOT NULL,
      linked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_link (caretaker_user_id, elder_user_id)
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS clinical_notes (
      id INT AUTO_INCREMENT PRIMARY KEY,
      doctor_user_id INT NOT NULL,
      elder_user_id INT NOT NULL,
      note TEXT NOT NULL,
      reference_type VARCHAR(60),
      reference_id BIGINT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      accessor_user_id INT NOT NULL,
      target_user_id INT NOT NULL,
      action VARCHAR(60) NOT NULL,
      resource VARCHAR(120) NOT NULL,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_target_time (target_user_id, timestamp)
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id INT PRIMARY KEY,
      sync_interval_days INT DEFAULT 7,
      home_latitude DECIMAL(10,7),
      home_longitude DECIMAL(10,7),
      role ENUM('elder','caretaker','doctor') DEFAULT 'elder',
      trigger_thresholds JSON,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  // ── Alert Panel tables ────────────────────────────────────────────────────
  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS alert_events (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      alert_type ENUM('fall','medication','sos','inactivity','location_anomaly','gait_fall_risk','bp_elevated','heart_rate_spike','heart_rate_drop','spo2_low','news2_high_risk','cognitive_decline_response','voice_dementia_marker','social_isolation_high') NOT NULL,
      severity ENUM('low','medium','high','critical') NOT NULL DEFAULT 'medium',
      detail TEXT,
      status ENUM('active','resolved','escalated','missed') NOT NULL DEFAULT 'active',
      triggered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      resolved_at DATETIME DEFAULT NULL,
      escalated_at DATETIME DEFAULT NULL,
      response TEXT DEFAULT NULL,
      INDEX idx_user_time (user_id, triggered_at),
      INDEX idx_user_status (user_id, status)
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS alert_settings (
      user_id INT PRIMARY KEY,
      escalation_timeout_sec INT DEFAULT 30,
      night_mode_enabled TINYINT(1) DEFAULT 0,
      night_mode_start TIME DEFAULT '22:00:00',
      night_mode_end TIME DEFAULT '07:00:00',
      night_volume INT DEFAULT 30,
      day_volume INT DEFAULT 80,
      channels_enabled JSON,
      contacts JSON,
      twilio_to_number VARCHAR(20) DEFAULT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  // ── Phase 2 tables ───────────────────────────────────────────────────────
  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS news2_scores (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      score INT NOT NULL,
      sub_scores_json JSON,
      missing_vitals_json JSON,
      alert_level VARCHAR(20),
      computed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user_time (user_id, computed_at)
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS medications (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      medication_name VARCHAR(120) NOT NULL,
      dose_mg DECIMAL(8,2),
      frequency VARCHAR(60),
      times_of_day JSON,
      start_date DATE,
      end_date DATE,
      active TINYINT(1) DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS medication_logs (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      medication_id INT NOT NULL,
      scheduled_at DATETIME NOT NULL,
      confirmed_at DATETIME DEFAULT NULL,
      status ENUM('pending','taken','missed') DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user_scheduled (user_id, scheduled_at)
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS gait_analyses (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      step_frequency DECIMAL(6,2),
      stride_regularity DECIMAL(6,4),
      amplitude DECIMAL(8,4),
      asymmetry_index DECIMAL(6,4),
      fall_risk_score DECIMAL(5,4),
      analyzed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user_time (user_id, analyzed_at)
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS checkin_metrics (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      checkin_id BIGINT,
      response_latency_ms INT,
      word_count INT,
      sentiment_score DECIMAL(4,3),
      lexical_diversity DECIMAL(4,3),
      computed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user_time (user_id, computed_at)
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS isolation_scores (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      score INT NOT NULL,
      checkin_compliance DECIMAL(5,2),
      room_diversity INT,
      communication_frequency INT,
      computed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await authDbPool.query(`
    CREATE TABLE IF NOT EXISTS voice_analyses (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      checkin_id BIGINT,
      f0_mean DECIMAL(8,2),
      f0_stddev DECIMAL(8,2),
      speech_rate DECIMAL(6,2),
      pause_frequency DECIMAL(6,2),
      jitter DECIMAL(8,4),
      voice_anomaly_score DECIMAL(5,4),
      analyzed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user_time (user_id, analyzed_at)
    )
  `);

  // Add explanation column to anomaly_alerts for LLM explanations
  try {
    await authDbPool.query(`ALTER TABLE anomaly_alerts ADD COLUMN explanation TEXT DEFAULT NULL`);
  } catch (e) { /* already exists */ }

  console.log(`MySQL ready: ${DB_NAME}.users table is available.`);
};

// Create transporter using Gmail SMTP and the provided App Password
const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: "mailsuhas.madhu@gmail.com", // Assuming this is also the sender
    pass: "gyqf oahv mfrx rqor",
  },
});

app.post("/api/sos-email", async (req, res) => {
  const { message, location } = req.body;

  const mailOptions = {
    from: "mailsuhas.madhu@gmail.com",
    to: "mailsuhas.madhu@gmail.com", // Default recipient
    subject: "URGENT: SOS Alert Triggered from Guardian Companion!",
    text: `🚨 URGENT SOS ALERT 🚨\n\n${
      message || "The emergency SOS button was pressed by the user."
    }\nLocation: ${location || "Unknown location"}`,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log("SOS email sent successfully.");
    res.status(200).json({ success: true, message: "Email sent successfully" });
  } catch (error) {
    console.error("Error sending email:", error);
    res.status(500).json({ success: false, error: "Failed to send email" });
  }
});

app.post("/api/auth/signup", async (req, res) => {
  const { name, email, password, role } = req.body;

  if (!name || !email || !password) {
    return res.status(400).json({ error: "Name, email, and password are required." });
  }

  const userRole = ["elder", "caretaker", "doctor"].includes(role) ? role : "elder";

  try {
    const normalizedEmail = String(email).trim().toLowerCase();
    const [existingRows] = await authDbPool.query("SELECT id FROM users WHERE email = ? LIMIT 1", [normalizedEmail]);

    if (existingRows.length > 0) {
      return res.status(409).json({ error: "Email already registered." });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const [insertResult] = await authDbPool.query(
      "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)",
      [name, normalizedEmail, passwordHash, userRole]
    );

    // Create user_settings row
    await authDbPool.query(
      "INSERT IGNORE INTO user_settings (user_id, role) VALUES (?, ?)",
      [insertResult.insertId, userRole]
    );

    const token = jwt.sign({ id: insertResult.insertId, role: userRole }, JWT_SECRET, { expiresIn: "30d" });
    return res.status(201).json({
      token,
      user: {
        id: insertResult.insertId,
        name,
        email: normalizedEmail,
        role: userRole,
      },
    });
  } catch (error) {
    console.error("Signup failed:", error);
    return res.status(500).json({ error: "Unable to create account." });
  }
});

app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required." });
  }

  try {
    const normalizedEmail = String(email).trim().toLowerCase();
    const [rows] = await authDbPool.query(
      "SELECT id, name, email, password_hash, role FROM users WHERE email = ? LIMIT 1",
      [normalizedEmail]
    );

    if (rows.length === 0) {
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const user = rows[0];
    const isValid = await bcrypt.compare(password, user.password_hash);

    if (!isValid) {
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const token = jwt.sign({ id: user.id, role: user.role || "elder" }, JWT_SECRET, { expiresIn: "30d" });
    return res.status(200).json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role || "elder",
      },
    });
  } catch (error) {
    console.error("Login failed:", error);
    return res.status(500).json({ error: "Unable to login." });
  }
});

const PORT = process.env.PORT || 3001;

// ── Internal webhook from Health_ML_Service ──────────────────────────────
app.post("/internal/anomaly-alert", async (req, res) => {
  const alert = req.body;
  if (!alert || !alert.user_id) return res.status(400).json({ error: "Invalid alert" });

  try {
    await authDbPool.query(
      "INSERT INTO anomaly_alerts (user_id, type, severity, value, threshold) VALUES (?, ?, ?, ?, ?)",
      [alert.user_id, alert.type, alert.severity, alert.value ?? null, alert.threshold ?? null]
    );

    // Also create an alert_event for the alert panel
    const [evResult] = await authDbPool.query(
      "INSERT INTO alert_events (user_id, alert_type, severity, detail) VALUES (?, ?, ?, ?)",
      [alert.user_id, alert.type, alert.severity, `Value: ${alert.value ?? "N/A"}`]
    ).catch(() => [{ insertId: null }]);
    broadcastToUser(alert.user_id, {
      type: "alert_event",
      event: { id: evResult?.insertId, alert_type: alert.type, severity: alert.severity, detail: `Value: ${alert.value ?? "N/A"}`, status: "active", triggered_at: new Date().toISOString() }
    });

    // Broadcast via WebSocket to caretakers monitoring this user
    broadcastToUser(alert.user_id, { type: "anomaly_alert", alert });

    // Forward high/critical to Telegram
    if (["high", "critical"].includes(alert.severity)) {
      const msg = `🚨 Health Alert for user ${alert.user_id}: ${alert.type} (${alert.severity}) — value: ${alert.value}`;
      const telegramToken = "8367204813:AAFhSRWxBC9VYDDGj_2YrbKl_84SFry30vg";
      const chatId = "8507257605";
      fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: msg }),
      }).catch(() => {});
    }

    res.status(200).json({ received: true });
  } catch (e) {
    console.error("anomaly-alert error:", e);
    res.status(500).json({ error: "Failed to store alert" });
  }
});

// ── Health vitals ─────────────────────────────────────────────────────────
app.get("/api/health/vitals/:userId", async (req, res) => {
  const { userId } = req.params;
  await auditLog(req.headers["x-user-id"] || userId, userId, "read", "health_readings");
  try {
    const [rows] = await authDbPool.query(
      `SELECT metric, value, unit, recorded_at, source
       FROM health_readings
       WHERE user_id = ?
       ORDER BY recorded_at DESC
       LIMIT 100`,
      [userId]
    );
    res.json({ vitals: rows });
  } catch (e) {
    res.status(500).json({ error: "Failed to fetch vitals" });
  }
});

// ── Risk prediction (proxy to ML service) ────────────────────────────────
app.get("/api/health/risk/:userId", async (req, res) => {
  const { userId } = req.params;
  await auditLog(req.headers["x-user-id"] || userId, userId, "read", "risk_predictions");
  try {
    const r = await fetch(`${HEALTH_ML_BASE}/risk/${userId}`);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    res.status(503).json({ error: "ML service unavailable" });
  }
});

// ── Sync status (proxy to ML service) ────────────────────────────────────
app.get("/api/health/sync-status/:userId", async (req, res) => {
  const { userId } = req.params;
  try {
    const r = await fetch(`${HEALTH_ML_BASE}/sync-status/${userId}`);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    res.status(503).json({ error: "ML service unavailable" });
  }
});

// ── Check-in response ─────────────────────────────────────────────────────
app.post("/api/health/checkin-response", async (req, res) => {
  const { user_id, prompt, response, trigger_type } = req.body;
  if (!user_id || !prompt || !trigger_type) {
    return res.status(400).json({ error: "Missing required fields" });
  }
  try {
    await authDbPool.query(
      "INSERT INTO checkin_responses (user_id, prompt, response, trigger_type, responded_at) VALUES (?, ?, ?, ?, NOW())",
      [user_id, prompt, response || null, trigger_type]
    );
    res.json({ saved: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to save response" });
  }
});

// ── Get elders linked to a caretaker ─────────────────────────────────────
app.get("/api/caretaker/elders", async (req, res) => {
  const userId = req.headers["x-user-id"] || req.query.userId;
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  try {
    const [rows] = await authDbPool.query(
      `SELECT u.id, u.name, u.email, cl.role as link_role
       FROM caretaker_links cl
       JOIN users u ON u.id = cl.elder_user_id
       WHERE cl.caretaker_user_id = ?`,
      [userId]
    );
    res.json({ elders: rows });
  } catch (e) {
    res.status(500).json({ error: "Failed to fetch elders" });
  }
});

// ── Link caretaker to elder by email ─────────────────────────────────────
app.post("/api/caretaker/link-by-email", async (req, res) => {
  const caretakerId = req.headers["x-user-id"];
  const { elder_email, role } = req.body;
  if (!caretakerId || !elder_email) return res.status(400).json({ error: "Missing fields" });
  try {
    const [elders] = await authDbPool.query(
      "SELECT id, name FROM users WHERE email = ? AND role = 'elder' LIMIT 1",
      [elder_email.trim().toLowerCase()]
    );
    if (!elders.length) return res.status(404).json({ error: "No elder account found with that email" });
    const elder = elders[0];
    await authDbPool.query(
      `INSERT INTO caretaker_links (caretaker_user_id, elder_user_id, role)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE role = VALUES(role)`,
      [caretakerId, elder.id, role || "caretaker"]
    );
    res.json({ elder_id: elder.id, elder_name: elder.name, linked: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to link accounts" });
  }
});

// ── Caretaker dashboard aggregate ────────────────────────────────────────
app.get("/api/caretaker/dashboard/:elderId", async (req, res) => {
  const { elderId } = req.params;
  try {
    const [[vitalsRows], [alertRows], [checkinRows]] = await Promise.all([
      authDbPool.query(
        "SELECT metric, value, unit, recorded_at FROM health_readings WHERE user_id = ? ORDER BY recorded_at DESC LIMIT 20",
        [elderId]
      ),
      authDbPool.query(
        "SELECT * FROM anomaly_alerts WHERE user_id = ? AND acknowledged_at IS NULL ORDER BY created_at DESC LIMIT 10",
        [elderId]
      ),
      authDbPool.query(
        "SELECT prompt, response, trigger_type, responded_at, created_at FROM checkin_responses WHERE user_id = ? ORDER BY created_at DESC LIMIT 5",
        [elderId]
      ),
    ]);

    // Get risk from ML service (non-blocking)
    let risk = null;
    try {
      const r = await fetch(`${HEALTH_ML_BASE}/risk/${elderId}`);
      risk = await r.json();
    } catch (_) {}

    // Get latest location
    const [locRows] = await authDbPool.query(
      "SELECT layer, room, latitude, longitude, accuracy, recorded_at FROM location_history WHERE user_id = ? ORDER BY recorded_at DESC LIMIT 1",
      [elderId]
    );

    res.json({
      vitals: vitalsRows,
      alerts: alertRows,
      checkins: checkinRows,
      risk,
      location: locRows[0] || null,
    });
  } catch (e) {
    console.error("dashboard error:", e);
    res.status(500).json({ error: "Failed to load dashboard" });
  }
});

// ── Location update ───────────────────────────────────────────────────────
app.post("/api/location/update", async (req, res) => {
  const { user_id, layer, source, room, latitude, longitude, accuracy } = req.body;
  if (!user_id || !layer) return res.status(400).json({ error: "Missing user_id or layer" });

  try {
    // Rate-limit: max once per 30s per user
    const [recent] = await authDbPool.query(
      "SELECT id FROM location_history WHERE user_id = ? AND recorded_at > DATE_SUB(NOW(), INTERVAL 30 SECOND) LIMIT 1",
      [user_id]
    );
    if (recent.length > 0) return res.json({ skipped: true, reason: "rate_limited" });

    await authDbPool.query(
      "INSERT INTO location_history (user_id, layer, source, room, latitude, longitude, accuracy) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [user_id, layer, source || null, room || null, latitude || null, longitude || null, accuracy || null]
    );
    res.json({ saved: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to save location" });
  }
});

// ── User created → init ML model ─────────────────────────────────────────
app.post("/api/user/created", async (req, res) => {
  const { user_id } = req.body;
  if (!user_id) return res.status(400).json({ error: "Missing user_id" });
  try {
    fetch(`${HEALTH_ML_BASE}/user/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: String(user_id) }),
    }).catch(() => {});
    res.json({ initiated: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to init user model" });
  }
});

// ── Weekly report ─────────────────────────────────────────────────────────
app.get("/api/health/report/:userId", async (req, res) => {
  const { userId } = req.params;
  await auditLog(req.headers["x-user-id"] || userId, userId, "read", "weekly_reports");
  try {
    const [rows] = await authDbPool.query(
      "SELECT * FROM weekly_reports WHERE user_id = ? ORDER BY generated_at DESC LIMIT 1",
      [userId]
    );
    if (rows.length) return res.json({ report: rows[0] });
    // Fallback: generate on-demand from ML service
    const r = await fetch(`${HEALTH_ML_BASE}/report/${userId}`);
    const data = await r.json();

    // If report was freshly generated, save to MySQL and email caretakers
    if (data.report && !rows.length) {
      try {
        await authDbPool.query(
          "INSERT INTO weekly_reports (user_id, week_start, report_json) VALUES (?, ?, ?)",
          [userId, data.report.week_start || new Date().toISOString().slice(0,10), JSON.stringify(data.report)]
        );
        // Email linked caretakers/doctors
        const [links] = await authDbPool.query(
          "SELECT u.email, u.name FROM caretaker_links cl JOIN users u ON u.id = cl.caretaker_user_id WHERE cl.elder_user_id = ?",
          [userId]
        );
        for (const link of links) {
          transporter.sendMail({
            from: "mailsuhas.madhu@gmail.com",
            to: link.email,
            subject: `Weekly Health Report — ${new Date().toLocaleDateString()}`,
            text: `Hello ${link.name},\n\nHere is the weekly health summary:\n\n${JSON.stringify(data.report, null, 2)}\n\nGuardian Companion`,
          }).catch(() => {});
        }
      } catch (_) {}
    }

    res.json(data);
  } catch (e) {
    res.status(503).json({ error: "Report unavailable" });
  }
});

// ── Email weekly report to caretakers ────────────────────────────────────
app.post("/api/health/report/email/:userId", async (req, res) => {
  const { userId } = req.params;
  try {
    const [rows] = await authDbPool.query(
      "SELECT * FROM weekly_reports WHERE user_id = ? ORDER BY generated_at DESC LIMIT 1",
      [userId]
    );
    if (!rows.length) return res.status(404).json({ error: "No report found" });
    const report = JSON.parse(rows[0].report_json);
    const [links] = await authDbPool.query(
      "SELECT u.email, u.name FROM caretaker_links cl JOIN users u ON u.id = cl.caretaker_user_id WHERE cl.elder_user_id = ?",
      [userId]
    );
    for (const link of links) {
      await transporter.sendMail({
        from: "mailsuhas.madhu@gmail.com",
        to: link.email,
        subject: `Weekly Health Report — ${new Date().toLocaleDateString()}`,
        text: `Hello ${link.name},\n\nHere is the weekly health summary:\n\n${JSON.stringify(report, null, 2)}\n\nGuardian Companion`,
      });
    }
    res.json({ sent: links.length });
  } catch (e) {
    res.status(500).json({ error: "Failed to send report emails" });
  }
});

// ── Acknowledge alert ─────────────────────────────────────────────────────
app.post("/api/alerts/acknowledge", async (req, res) => {
  const { alert_id, user_id } = req.body;
  if (!alert_id) return res.status(400).json({ error: "Missing alert_id" });
  try {
    await authDbPool.query(
      "UPDATE anomaly_alerts SET acknowledged_at = NOW() WHERE id = ? AND user_id = ?",
      [alert_id, user_id]
    );
    res.json({ acknowledged: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to acknowledge" });
  }
});

// ── Health sync (bulk insert from IndexedDB) ──────────────────────────────
app.post("/api/health/sync", async (req, res) => {
  const { user_id, readings } = req.body;
  if (!user_id || !Array.isArray(readings) || readings.length === 0) {
    return res.status(400).json({ error: "Missing user_id or readings" });
  }
  try {
    const values = readings.map(r => [
      user_id, r.source, r.metric, r.value, r.unit, r.recorded_at
    ]);
    await authDbPool.query(
      "INSERT INTO health_readings (user_id, source, metric, value, unit, recorded_at) VALUES ?",
      [values]
    );
    res.json({ inserted: readings.length });
  } catch (e) {
    res.status(500).json({ error: "Sync failed" });
  }
});

// ── Clinical notes (doctor only) ──────────────────────────────────────────
app.post("/api/clinical-notes", requireRole("doctor"), async (req, res) => {
  const { elder_user_id, note, reference_type, reference_id } = req.body;
  if (!elder_user_id || !note) return res.status(400).json({ error: "Missing fields" });
  try {
    await authDbPool.query(
      "INSERT INTO clinical_notes (doctor_user_id, elder_user_id, note, reference_type, reference_id) VALUES (?, ?, ?, ?, ?)",
      [req.userId, elder_user_id, note, reference_type || null, reference_id || null]
    );
    res.json({ saved: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to save note" });
  }
});

app.get("/api/clinical-notes/:elderId", requireRole("doctor"), async (req, res) => {
  const { elderId } = req.params;
  try {
    const [rows] = await authDbPool.query(
      "SELECT * FROM clinical_notes WHERE elder_user_id = ? ORDER BY created_at DESC",
      [elderId]
    );
    res.json({ notes: rows });
  } catch (e) {
    res.status(500).json({ error: "Failed to fetch notes" });
  }
});

// ── SSE stream for check-in prompts ──────────────────────────────────────
const checkinClients = new Map(); // userId -> res

app.get("/api/checkin/stream/:userId", (req, res) => {
  const { userId } = req.params;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  checkinClients.set(userId, res);
  req.on("close", () => checkinClients.delete(userId));
});

// Helper to push check-in to SSE client
const pushCheckin = (userId, question, triggerType) => {
  const client = checkinClients.get(String(userId));
  if (client) {
    client.write(`data: ${JSON.stringify({ question, trigger_type: triggerType })}\n\n`);
  }
};

// ── Alert Panel routes ────────────────────────────────────────────────────

// Get alert events for an elder (last 50)
app.get("/api/alerts/events/:userId", async (req, res) => {
  const { userId } = req.params;
  const { date } = req.query;
  try {
    const dateFilter = date ? `AND DATE(triggered_at) = '${date}'` : "AND triggered_at > DATE_SUB(NOW(), INTERVAL 24 HOUR)";
    const [rows] = await authDbPool.query(
      `SELECT * FROM alert_events WHERE user_id = ? ${dateFilter} ORDER BY triggered_at DESC LIMIT 50`,
      [userId]
    );
    // Metrics
    const [metrics] = await authDbPool.query(
      `SELECT
        COUNT(*) as total,
        SUM(status = 'resolved') as self_resolved,
        SUM(status = 'escalated') as escalated,
        SUM(status = 'active') as active
       FROM alert_events WHERE user_id = ? AND DATE(triggered_at) = CURDATE()`,
      [userId]
    );
    res.json({ events: rows, metrics: metrics[0] });
  } catch (e) { res.status(500).json({ error: "Failed to fetch alert events" }); }
});

// Create a new alert event
app.post("/api/alerts/events", async (req, res) => {
  const { user_id, alert_type, severity, detail } = req.body;
  if (!user_id || !alert_type) return res.status(400).json({ error: "Missing fields" });
  try {
    const [result] = await authDbPool.query(
      "INSERT INTO alert_events (user_id, alert_type, severity, detail) VALUES (?, ?, ?, ?)",
      [user_id, alert_type, severity || "medium", detail || null]
    );
    // Broadcast via WebSocket
    broadcastToUser(user_id, { type: "alert_event", event: { id: result.insertId, alert_type, severity, detail, status: "active", triggered_at: new Date().toISOString() } });
    res.json({ id: result.insertId });
  } catch (e) { res.status(500).json({ error: "Failed to create alert event" }); }
});

// Resolve an alert event
app.post("/api/alerts/events/:eventId/resolve", async (req, res) => {
  const { eventId } = req.params;
  const { response, user_id } = req.body;
  try {
    await authDbPool.query(
      "UPDATE alert_events SET status = 'resolved', resolved_at = NOW(), response = ? WHERE id = ?",
      [response || "I'm OK", eventId]
    );
    if (user_id) broadcastToUser(user_id, { type: "alert_resolved", event_id: Number(eventId) });
    res.json({ resolved: true });
  } catch (e) { res.status(500).json({ error: "Failed to resolve" }); }
});

// Escalate an alert event
app.post("/api/alerts/events/:eventId/escalate", async (req, res) => {
  const { eventId } = req.params;
  const { user_id, elder_name, alert_type } = req.body;
  try {
    await authDbPool.query(
      "UPDATE alert_events SET status = 'escalated', escalated_at = NOW() WHERE id = ?",
      [eventId]
    );

    // Get alert settings for this user
    const [settings] = await authDbPool.query(
      "SELECT * FROM alert_settings WHERE user_id = ?", [user_id]
    );
    const contacts = settings[0]?.contacts ? JSON.parse(settings[0].contacts) : [];

    // Telegram escalation
    const telegramToken = "8367204813:AAFhSRWxBC9VYDDGj_2YrbKl_84SFry30vg";
    const chatId = "8507257605";
    const msg = `🚨 ESCALATED — No response from ${elder_name || "elder"}\nAlert: ${alert_type?.replace(/_/g, " ")}\nTime: ${new Date().toLocaleTimeString()}\nPlease check immediately.`;
    fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: msg }),
    }).catch(() => {});

    // Email escalation via Nodemailer
    const [linkedCaretakers] = await authDbPool.query(
      "SELECT u.email, u.name FROM caretaker_links cl JOIN users u ON u.id = cl.caretaker_user_id WHERE cl.elder_user_id = ?",
      [user_id]
    );
    for (const ct of linkedCaretakers) {
      transporter.sendMail({
        from: "mailsuhas.madhu@gmail.com",
        to: ct.email,
        subject: `🚨 ESCALATED ALERT — ${elder_name || "Elder"} needs attention`,
        text: msg,
      }).catch(() => {});
    }

    // Twilio SMS — stub (add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM env vars)
    const twilioSid = process.env.TWILIO_ACCOUNT_SID;
    const twilioToken = process.env.TWILIO_AUTH_TOKEN;
    const twilioFrom = process.env.TWILIO_FROM;
    if (twilioSid && twilioToken && twilioFrom) {
      for (const contact of contacts.filter(c => c.sms)) {
        fetch(`https://api.twilio.com/2010-04-01/Accounts/${twilioSid}/Messages.json`, {
          method: "POST",
          headers: {
            "Authorization": "Basic " + Buffer.from(`${twilioSid}:${twilioToken}`).toString("base64"),
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ To: contact.phone, From: twilioFrom, Body: msg }).toString(),
        }).catch(() => {});
      }
    }

    if (user_id) broadcastToUser(user_id, { type: "alert_escalated", event_id: Number(eventId) });
    res.json({ escalated: true });
  } catch (e) { res.status(500).json({ error: "Failed to escalate" }); }
});

// Get/update alert settings for a user
app.get("/api/alerts/settings/:userId", async (req, res) => {
  const { userId } = req.params;
  try {
    const [rows] = await authDbPool.query("SELECT * FROM alert_settings WHERE user_id = ?", [userId]);
    if (rows.length) return res.json(rows[0]);
    // Return defaults
    res.json({
      user_id: userId, escalation_timeout_sec: 30, night_mode_enabled: 0,
      night_mode_start: "22:00:00", night_mode_end: "07:00:00",
      night_volume: 30, day_volume: 80,
      channels_enabled: { fall: true, medication: true, sos: true, inactivity: true },
      contacts: [],
    });
  } catch (e) { res.status(500).json({ error: "Failed to fetch settings" }); }
});

app.post("/api/alerts/settings/:userId", async (req, res) => {
  const { userId } = req.params;
  const { escalation_timeout_sec, night_mode_enabled, night_mode_start, night_mode_end, night_volume, day_volume, channels_enabled, contacts } = req.body;
  try {
    await authDbPool.query(
      `INSERT INTO alert_settings (user_id, escalation_timeout_sec, night_mode_enabled, night_mode_start, night_mode_end, night_volume, day_volume, channels_enabled, contacts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         escalation_timeout_sec = VALUES(escalation_timeout_sec),
         night_mode_enabled = VALUES(night_mode_enabled),
         night_mode_start = VALUES(night_mode_start),
         night_mode_end = VALUES(night_mode_end),
         night_volume = VALUES(night_volume),
         day_volume = VALUES(day_volume),
         channels_enabled = VALUES(channels_enabled),
         contacts = VALUES(contacts)`,
      [userId, escalation_timeout_sec ?? 30, night_mode_enabled ?? 0,
       night_mode_start ?? "22:00:00", night_mode_end ?? "07:00:00",
       night_volume ?? 30, day_volume ?? 80,
       JSON.stringify(channels_enabled ?? {}), JSON.stringify(contacts ?? [])]
    );
    res.json({ saved: true });
  } catch (e) { res.status(500).json({ error: "Failed to save settings" }); }
});

// ── Medication routes ─────────────────────────────────────────────────────
app.get("/api/medications/:userId", async (req, res) => {
  const { userId } = req.params;
  try {
    const [meds] = await authDbPool.query(
      "SELECT * FROM medications WHERE user_id = ? AND active = 1 ORDER BY created_at DESC",
      [userId]
    );
    // Get today's logs
    const [logs] = await authDbPool.query(
      "SELECT ml.*, m.medication_name FROM medication_logs ml JOIN medications m ON m.id = ml.medication_id WHERE ml.user_id = ? AND DATE(ml.scheduled_at) = CURDATE() ORDER BY ml.scheduled_at",
      [userId]
    );
    res.json({ medications: meds, today_logs: logs });
  } catch (e) { res.status(500).json({ error: "Failed to fetch medications" }); }
});

app.post("/api/medications", async (req, res) => {
  const { user_id, medication_name, dose_mg, frequency, times_of_day, start_date, end_date } = req.body;
  if (!user_id || !medication_name) return res.status(400).json({ error: "Missing required fields" });
  try {
    const [result] = await authDbPool.query(
      "INSERT INTO medications (user_id, medication_name, dose_mg, frequency, times_of_day, start_date, end_date) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [user_id, medication_name, dose_mg || null, frequency || null, JSON.stringify(times_of_day || []), start_date || null, end_date || null]
    );
    // Check drug interactions via OpenFDA
    let interactions = [];
    try {
      const [existingMeds] = await authDbPool.query(
        "SELECT medication_name FROM medications WHERE user_id = ? AND active = 1 AND id != ?",
        [user_id, result.insertId]
      );
      if (existingMeds.length > 0) {
        const drugName = encodeURIComponent(medication_name);
        const fdaRes = await fetch(`https://api.fda.gov/drug/label.json?search=drug_interactions:"${drugName}"&limit=3`);
        if (fdaRes.ok) {
          const fdaData = await fdaRes.json();
          interactions = fdaData.results?.slice(0, 3).map(r => r.drug_interactions?.[0]?.slice(0, 200)) || [];
        }
      }
    } catch { /* non-blocking */ }
    res.json({ id: result.insertId, interactions });
  } catch (e) { res.status(500).json({ error: "Failed to add medication" }); }
});

app.post("/api/medications/confirm", async (req, res) => {
  const { user_id, medication_id, scheduled_at } = req.body;
  if (!user_id || !medication_id) return res.status(400).json({ error: "Missing fields" });
  try {
    await authDbPool.query(
      `INSERT INTO medication_logs (user_id, medication_id, scheduled_at, confirmed_at, status)
       VALUES (?, ?, ?, NOW(), 'taken')
       ON DUPLICATE KEY UPDATE confirmed_at = NOW(), status = 'taken'`,
      [user_id, medication_id, scheduled_at || new Date().toISOString()]
    );
    res.json({ confirmed: true });
  } catch (e) { res.status(500).json({ error: "Failed to confirm dose" }); }
});

app.delete("/api/medications/:medId", async (req, res) => {
  const { medId } = req.params;
  try {
    await authDbPool.query("UPDATE medications SET active = 0 WHERE id = ?", [medId]);
    res.json({ deleted: true });
  } catch (e) { res.status(500).json({ error: "Failed to delete medication" }); }
});

// ── NEWS2 score ───────────────────────────────────────────────────────────
app.get("/api/health/news2/:userId", async (req, res) => {
  const { userId } = req.params;
  try {
    const [rows] = await authDbPool.query(
      "SELECT * FROM news2_scores WHERE user_id = ? ORDER BY computed_at DESC LIMIT 1",
      [userId]
    );
    if (rows.length) return res.json(rows[0]);
    // Compute on demand from latest vitals
    const [vitals] = await authDbPool.query(
      "SELECT metric, value FROM health_readings WHERE user_id = ? ORDER BY recorded_at DESC LIMIT 50",
      [userId]
    );
    const latest = {};
    for (const v of vitals) { if (!latest[v.metric]) latest[v.metric] = v.value; }
    const news2 = computeNEWS2(latest);
    await authDbPool.query(
      "INSERT INTO news2_scores (user_id, score, sub_scores_json, missing_vitals_json, alert_level) VALUES (?, ?, ?, ?, ?)",
      [userId, news2.score, JSON.stringify(news2.sub_scores), JSON.stringify(news2.missing_vitals), news2.alert_level]
    );
    res.json(news2);
  } catch (e) { res.status(500).json({ error: "Failed to compute NEWS2" }); }
});

// NEWS2 computation helper
function computeNEWS2(vitals) {
  const sub_scores = {};
  const missing_vitals = [];
  let total = 0;

  // Respiratory rate
  const rr = vitals.respiratory_rate;
  if (rr != null) {
    if (rr <= 8) sub_scores.respiratory_rate = 3;
    else if (rr <= 11) sub_scores.respiratory_rate = 1;
    else if (rr <= 20) sub_scores.respiratory_rate = 0;
    else if (rr <= 24) sub_scores.respiratory_rate = 2;
    else sub_scores.respiratory_rate = 3;
    total += sub_scores.respiratory_rate;
  } else { missing_vitals.push("respiratory_rate"); }

  // SpO2
  const spo2 = vitals.spo2;
  if (spo2 != null) {
    if (spo2 <= 91) sub_scores.spo2 = 3;
    else if (spo2 <= 93) sub_scores.spo2 = 2;
    else if (spo2 <= 95) sub_scores.spo2 = 1;
    else sub_scores.spo2 = 0;
    total += sub_scores.spo2;
  } else { missing_vitals.push("spo2"); }

  // Systolic BP
  const sbp = vitals.blood_pressure_systolic;
  if (sbp != null) {
    if (sbp <= 90) sub_scores.systolic_bp = 3;
    else if (sbp <= 100) sub_scores.systolic_bp = 2;
    else if (sbp <= 110) sub_scores.systolic_bp = 1;
    else if (sbp <= 219) sub_scores.systolic_bp = 0;
    else sub_scores.systolic_bp = 3;
    total += sub_scores.systolic_bp;
  } else { missing_vitals.push("blood_pressure_systolic"); }

  // Heart rate
  const hr = vitals.heart_rate;
  if (hr != null) {
    if (hr <= 40) sub_scores.heart_rate = 3;
    else if (hr <= 50) sub_scores.heart_rate = 1;
    else if (hr <= 90) sub_scores.heart_rate = 0;
    else if (hr <= 110) sub_scores.heart_rate = 1;
    else if (hr <= 130) sub_scores.heart_rate = 2;
    else sub_scores.heart_rate = 3;
    total += sub_scores.heart_rate;
  } else { missing_vitals.push("heart_rate"); }

  // Temperature
  const temp = vitals.temperature;
  if (temp != null) {
    if (temp <= 35.0) sub_scores.temperature = 3;
    else if (temp <= 36.0) sub_scores.temperature = 1;
    else if (temp <= 38.0) sub_scores.temperature = 0;
    else if (temp <= 39.0) sub_scores.temperature = 1;
    else sub_scores.temperature = 2;
    total += sub_scores.temperature;
  } else { missing_vitals.push("temperature"); }

  // Consciousness (default alert = 0 if not provided)
  sub_scores.consciousness = 0;

  const alert_level = total >= 7 ? "high" : total >= 5 ? "medium" : total >= 1 ? "low" : "normal";
  return { score: total, sub_scores, missing_vitals, alert_level, computed_at: new Date().toISOString() };
}

// ── Gait analysis store ───────────────────────────────────────────────────
app.post("/api/health/gait", async (req, res) => {
  const { user_id, step_frequency, stride_regularity, amplitude, asymmetry_index, fall_risk_score } = req.body;
  if (!user_id) return res.status(400).json({ error: "Missing user_id" });
  try {
    await authDbPool.query(
      "INSERT INTO gait_analyses (user_id, step_frequency, stride_regularity, amplitude, asymmetry_index, fall_risk_score) VALUES (?, ?, ?, ?, ?, ?)",
      [user_id, step_frequency || null, stride_regularity || null, amplitude || null, asymmetry_index || null, fall_risk_score || null]
    );
    // Alert if fall risk high
    if (fall_risk_score > 0.7) {
      await authDbPool.query(
        "INSERT INTO anomaly_alerts (user_id, type, severity, value) VALUES (?, 'gait_fall_risk', 'medium', ?)",
        [user_id, fall_risk_score]
      );
    }
    res.json({ saved: true });
  } catch (e) { res.status(500).json({ error: "Failed to save gait data" }); }
});

// ── Social isolation score ────────────────────────────────────────────────
app.get("/api/health/isolation/:userId", async (req, res) => {
  const { userId } = req.params;
  try {
    const [rows] = await authDbPool.query(
      "SELECT * FROM isolation_scores WHERE user_id = ? ORDER BY computed_at DESC LIMIT 1",
      [userId]
    );
    if (rows.length) return res.json(rows[0]);

    // Compute on demand
    const [checkins] = await authDbPool.query(
      "SELECT COUNT(*) as total, SUM(response IS NOT NULL) as responded FROM checkin_responses WHERE user_id = ? AND created_at > DATE_SUB(NOW(), INTERVAL 7 DAY)",
      [userId]
    );
    const [rooms] = await authDbPool.query(
      "SELECT COUNT(DISTINCT room) as distinct_rooms FROM location_history WHERE user_id = ? AND recorded_at > DATE_SUB(NOW(), INTERVAL 7 DAY)",
      [userId]
    );

    const compliance = checkins[0].total > 0 ? (checkins[0].responded / checkins[0].total) : 0;
    const roomDiversity = rooms[0].distinct_rooms || 0;
    const isolationScore = Math.round(
      (1 - compliance) * 35 +
      Math.max(0, (5 - roomDiversity) / 5) * 30 +
      35 // communication frequency placeholder
    );

    await authDbPool.query(
      "INSERT INTO isolation_scores (user_id, score, checkin_compliance, room_diversity, communication_frequency) VALUES (?, ?, ?, ?, ?)",
      [userId, Math.min(100, isolationScore), Math.round(compliance * 100), roomDiversity, 0]
    );
    res.json({ score: Math.min(100, isolationScore), checkin_compliance: compliance, room_diversity: roomDiversity });
  } catch (e) { res.status(500).json({ error: "Failed to compute isolation score" }); }
});

// ── Cognitive metrics ─────────────────────────────────────────────────────
app.get("/api/health/cognitive/:userId", async (req, res) => {
  const { userId } = req.params;
  try {
    const [rows] = await authDbPool.query(
      "SELECT * FROM checkin_metrics WHERE user_id = ? ORDER BY computed_at DESC LIMIT 30",
      [userId]
    );
    res.json({ metrics: rows });
  } catch (e) { res.status(500).json({ error: "Failed to fetch cognitive metrics" }); }
});

app.post("/api/health/checkin-metrics", async (req, res) => {
  const { user_id, checkin_id, response_latency_ms, word_count, sentiment_score, lexical_diversity } = req.body;
  if (!user_id) return res.status(400).json({ error: "Missing user_id" });
  try {
    await authDbPool.query(
      "INSERT INTO checkin_metrics (user_id, checkin_id, response_latency_ms, word_count, sentiment_score, lexical_diversity) VALUES (?, ?, ?, ?, ?, ?)",
      [user_id, checkin_id || null, response_latency_ms || null, word_count || null, sentiment_score || null, lexical_diversity || null]
    );
    res.json({ saved: true });
  } catch (e) { res.status(500).json({ error: "Failed to save metrics" }); }
});

// ── Voice analysis store ──────────────────────────────────────────────────
app.post("/api/health/voice", async (req, res) => {
  const { user_id, checkin_id, f0_mean, f0_stddev, speech_rate, pause_frequency, jitter, voice_anomaly_score } = req.body;
  if (!user_id) return res.status(400).json({ error: "Missing user_id" });
  try {
    await authDbPool.query(
      "INSERT INTO voice_analyses (user_id, checkin_id, f0_mean, f0_stddev, speech_rate, pause_frequency, jitter, voice_anomaly_score) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [user_id, checkin_id || null, f0_mean || null, f0_stddev || null, speech_rate || null, pause_frequency || null, jitter || null, voice_anomaly_score || null]
    );
    res.json({ saved: true });
  } catch (e) { res.status(500).json({ error: "Failed to save voice analysis" }); }
});

// ── LLM contextual alert explanation ─────────────────────────────────────
const GROQ_API_KEY = process.env.VITE_GROQ_API_KEY || process.env.GROQ_API_KEY || "";
const explanationCache = new Map(); // (type+severity) -> { text, expires }

async function generateAlertExplanation(alert, elderName) {
  const cacheKey = `${alert.type}_${alert.severity}`;
  const cached = explanationCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.text;

  if (!GROQ_API_KEY) {
    return `${alert.type.replace(/_/g, " ")} detected for ${elderName}. Value: ${alert.value}. Please check on them.`;
  }

  try {
    const prompt = `You are a medical assistant. In 2-3 plain sentences, explain this health alert to a family caretaker (not a doctor). Be clear and actionable. Alert: type=${alert.type}, severity=${alert.severity}, value=${alert.value}. Patient first name: ${elderName}. Do not use medical jargon.`;
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${GROQ_API_KEY}` },
      body: JSON.stringify({ model: "llama-3.1-8b-instant", temperature: 0.3, messages: [{ role: "user", content: prompt }] }),
    });
    if (res.ok) {
      const data = await res.json();
      const text = data.choices?.[0]?.message?.content?.trim() || "";
      if (text) {
        explanationCache.set(cacheKey, { text, expires: Date.now() + 3600000 });
        return text;
      }
    }
  } catch { /* fallback */ }
  return `${alert.type.replace(/_/g, " ")} detected for ${elderName}. Please check on them.`;
}

// ── Direct vitals ingest with static fallback thresholds ─────────────────
app.post("/api/health/ingest", async (req, res) => {
  const { user_id, metric, value, source, unit, recorded_at } = req.body;
  if (!user_id || !metric || value === undefined) {
    return res.status(400).json({ error: "Missing required fields" });
  }

  // Store reading
  try {
    await authDbPool.query(
      "INSERT INTO health_readings (user_id, source, metric, value, unit, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
      [user_id, source || "manual", metric, value, unit || "", recorded_at || new Date().toISOString()]
    );
  } catch (e) { /* continue even if store fails */ }

  // Try ML service first
  try {
    const r = await fetch(`${HEALTH_ML_BASE}/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_id, source: source || "manual", metric, value, unit: unit || "", recorded_at: recorded_at || new Date().toISOString() }),
    });
    const data = await r.json();
    return res.json(data);
  } catch (_) {
    // ML service unavailable — apply static fallback thresholds
    let alertType = null;
    let severity = "medium";
    if (metric === "heart_rate" && value > 120) { alertType = "heart_rate_spike"; severity = "high"; }
    if (metric === "blood_pressure_systolic" && value > 160) { alertType = "bp_elevated"; severity = "high"; }
    if (metric === "spo2" && value < 90) { alertType = "spo2_low"; severity = "critical"; }

    if (alertType) {
      try {
        await authDbPool.query(
          "INSERT INTO anomaly_alerts (user_id, type, severity, value) VALUES (?, ?, ?, ?)",
          [user_id, alertType, severity, value]
        );
        const msg = `🚨 [Fallback] Health Alert for user ${user_id}: ${alertType} — value: ${value}`;
        const telegramToken = "8367204813:AAFhSRWxBC9VYDDGj_2YrbKl_84SFry30vg";
        fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: "8507257605", text: msg }),
        }).catch(() => {});
      } catch (_) {}
    }
    return res.json({ status: "ok", fallback: true, alert_sent: !!alertType });
  }
});

// ── Checkin_Engine worker thread ──────────────────────────────────────────
const CHECKIN_WORKER_CODE = `
const { parentPort, workerData } = require('worker_threads');
const mysql = require('mysql2/promise');

const DB_CONFIG = workerData.dbConfig;
const DB_NAME = workerData.dbName;
const TELEGRAM_TOKEN = "8367204813:AAFhSRWxBC9VYDDGj_2YrbKl_84SFry30vg";
const TELEGRAM_CHAT_ID = "8507257605";

// Track prompts per user per hour: userId -> [timestamps]
const promptHistory = {};
// Track pending check-ins: userId -> { question, sentAt, triggerType }
const pendingCheckins = {};

async function sendTelegram(msg) {
  try {
    const https = require('https');
    const body = JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: msg });
    const options = {
      hostname: 'api.telegram.org',
      path: '/bot' + TELEGRAM_TOKEN + '/sendMessage',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    };
    const req = https.request(options);
    req.write(body);
    req.end();
  } catch(e) {}
}

function canSendPrompt(userId) {
  const now = Date.now();
  const history = promptHistory[userId] || [];
  const recent = history.filter(t => now - t < 3600000); // last 1 hour
  promptHistory[userId] = recent;
  return recent.length < 3;
}

function recordPrompt(userId) {
  if (!promptHistory[userId]) promptHistory[userId] = [];
  promptHistory[userId].push(Date.now());
}

async function checkTriggers(pool) {
  try {
    const [users] = await pool.query("SELECT id, name FROM users WHERE role = 'elder'");
    for (const user of users) {
      const userId = user.id;
      if (!canSendPrompt(userId)) continue;

      // Check pending (no response in 5 min)
      const pending = pendingCheckins[userId];
      if (pending && (Date.now() - pending.sentAt) > 300000) {
        await sendTelegram('No response to check-in from ' + user.name + ': "' + pending.question + '". Please check on them.');
        delete pendingCheckins[userId];
      }

      // Trigger: medication missed dose check
      const [missedMeds] = await pool.query(
        "SELECT ml.id, m.medication_name, ml.scheduled_at FROM medication_logs ml JOIN medications m ON m.id = ml.medication_id WHERE ml.user_id = ? AND ml.status = 'pending' AND ml.scheduled_at < DATE_SUB(NOW(), INTERVAL 60 MINUTE) LIMIT 1",
        [userId]
      );
      if (missedMeds.length > 0 && canSendPrompt(userId)) {
        const med = missedMeds[0];
        const question = "Did you take your " + med.medication_name + "? It was due at " + new Date(med.scheduled_at).toLocaleTimeString() + ".";
        parentPort.postMessage({ type: 'checkin', userId, question, triggerType: 'medication' });
        pendingCheckins[userId] = { question, sentAt: Date.now(), triggerType: 'medication' };
        recordPrompt(userId);
        // Mark as missed
        await pool.query("UPDATE medication_logs SET status = 'missed' WHERE id = ?", [med.id]);
        // Create alert event
        await pool.query(
          "INSERT INTO alert_events (user_id, alert_type, severity, detail) VALUES (?, 'medication', 'medium', ?)",
          [userId, "Missed dose: " + med.medication_name]
        );
      }

      // Trigger D: end-of-day check-in (20:00-22:00)
      const hour = new Date().getHours();
      if (hour >= 20 && hour < 22) {
        const [todayCheckins] = await pool.query(
          "SELECT id FROM checkin_responses WHERE user_id = ? AND DATE(created_at) = CURDATE() AND trigger_type = 'end_of_day' LIMIT 1",
          [userId]
        );
        if (todayCheckins.length === 0) {
          const question = "How was your day today?";
          parentPort.postMessage({ type: 'checkin', userId, question, triggerType: 'end_of_day' });
          pendingCheckins[userId] = { question, sentAt: Date.now(), triggerType: 'end_of_day' };
          recordPrompt(userId);
          await pool.query(
            "INSERT INTO checkin_responses (user_id, prompt, trigger_type) VALUES (?, ?, ?)",
            [userId, question, 'end_of_day']
          );
        }
      }

      // Trigger: location anomaly — too long in same room
      const [locRows] = await pool.query(
        "SELECT room, recorded_at FROM location_history WHERE user_id = ? AND layer = 'wifi_fingerprint' ORDER BY recorded_at DESC LIMIT 1",
        [userId]
      );
      if (locRows.length > 0) {
        const room = locRows[0].room;
        const enteredAt = new Date(locRows[0].recorded_at).getTime();
        const minutesInRoom = (Date.now() - enteredAt) / 60000;
        const isBathroom = room && (room.toLowerCase().includes('bath') || room.toLowerCase().includes('toilet') || room.toLowerCase().includes('wc'));
        const threshold = isBathroom ? 15 : 60;
        if (minutesInRoom > threshold && canSendPrompt(userId)) {
          const question = isBathroom
            ? "You've been in " + room + " for over " + Math.round(minutesInRoom) + " minutes — are you okay?"
            : "You've been in " + room + " for a while — is everything alright?";
          parentPort.postMessage({ type: 'checkin', userId, question, triggerType: 'location_anomaly' });
          pendingCheckins[userId] = { question, sentAt: Date.now(), triggerType: 'location_anomaly' };
          recordPrompt(userId);
        }
      }

      // Trigger: unacknowledged high anomaly alerts
      const [alerts] = await pool.query(
        "SELECT type, severity FROM anomaly_alerts WHERE user_id = ? AND acknowledged_at IS NULL AND severity IN ('high','critical') AND created_at > DATE_SUB(NOW(), INTERVAL 10 MINUTE) LIMIT 1",
        [userId]
      );
      if (alerts.length > 0) {
        const atype = alerts[0].type;
        let question = "Are you okay?";
        if (atype === 'heart_rate_spike') question = "Your heart rate seems elevated — are you feeling okay?";
        else if (atype === 'heart_rate_drop') question = "Your heart rate seems low — are you feeling okay?";
        else if (atype === 'inactivity_prolonged') question = "It looks like you haven't moved in a while — are you comfortable?";
        else if (atype === 'location_anomaly') question = "You've been in the same place for a while — is everything alright?";
        parentPort.postMessage({ type: 'checkin', userId, question, triggerType: atype });
        pendingCheckins[userId] = { question, sentAt: Date.now(), triggerType: atype };
        recordPrompt(userId);
      }
    }
  } catch(e) {
    console.error('Checkin worker error:', e.message);
  }
}

async function main() {
  const pool = mysql.createPool({ ...DB_CONFIG, database: DB_NAME, connectionLimit: 2 });
  setInterval(() => checkTriggers(pool), 60000);
  console.log('Checkin_Engine worker started');
}

main();
`;

// Start the Checkin_Engine worker after DB is ready
let checkinWorker = null;
const startCheckinWorker = () => {
  try {
    const workerPath = join(__dirname, "checkin_worker.cjs");
    writeFileSync(workerPath, CHECKIN_WORKER_CODE);
    checkinWorker = new Worker(workerPath, {
      workerData: { dbConfig: DB_CONFIG, dbName: DB_NAME }
    });
    checkinWorker.on("message", (msg) => {
      if (msg.type === "checkin") {
        pushCheckin(msg.userId, msg.question, msg.triggerType);
      }
    });
    checkinWorker.on("error", (e) => console.error("Checkin worker error:", e));
    console.log("✅ Checkin_Engine worker started");
  } catch (e) {
    console.error("Failed to start Checkin_Engine worker:", e.message);
  }
};
initializeDatabase()
  .then(() => {
    httpServer.listen(PORT, () => {
      console.log(`Guardian backend running on http://localhost:${PORT}`);
    });
    startCheckinWorker();
  })
  .catch((error) => {
    console.error("Failed to initialize backend:", error);
    process.exit(1);
  });
