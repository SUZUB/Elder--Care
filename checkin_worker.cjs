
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
