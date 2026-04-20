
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
