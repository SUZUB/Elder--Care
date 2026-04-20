/**
 * add_user.js — Quick CLI to add a new user and optionally link them
 *
 * Usage:
 *   node add_user.js --role elder --name "John Doe" --email john@example.com --password secret123
 *   node add_user.js --role caretaker --name "Jane Doe" --email jane@example.com --password secret123 --elder_email john@example.com
 *   node add_user.js --role doctor --name "Dr. Smith" --email dr@example.com --password secret123 --elder_email john@example.com
 */
import mysql from "mysql2/promise";
import bcrypt from "bcryptjs";

const DB_CONFIG = {
  host: process.env.DB_HOST || "localhost",
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "password",
  database: process.env.DB_NAME || "mydatabase1",
};

// Parse CLI args
const args = {};
process.argv.slice(2).forEach((arg, i, arr) => {
  if (arg.startsWith("--")) args[arg.slice(2)] = arr[i + 1];
});

const { role, name, email, password, elder_email } = args;

if (!role || !name || !email || !password) {
  console.log(`
Usage:
  node add_user.js --role elder --name "Name" --email email@x.com --password pass123
  node add_user.js --role caretaker --name "Name" --email email@x.com --password pass123 --elder_email patient@x.com
  node add_user.js --role doctor --name "Dr. Name" --email email@x.com --password pass123 --elder_email patient@x.com

Roles: elder | caretaker | doctor
  `);
  process.exit(1);
}

if (!["elder", "caretaker", "doctor"].includes(role)) {
  console.error("❌ Role must be: elder, caretaker, or doctor");
  process.exit(1);
}

async function run() {
  const pool = await mysql.createPool({ ...DB_CONFIG, connectionLimit: 3 });

  // Check if email already exists
  const [existing] = await pool.query("SELECT id FROM users WHERE email = ?", [email.toLowerCase()]);
  if (existing.length > 0) {
    console.error(`❌ Email ${email} is already registered`);
    await pool.end();
    process.exit(1);
  }

  // Create user
  const hash = await bcrypt.hash(password, 10);
  const [result] = await pool.query(
    "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)",
    [name, email.toLowerCase(), hash, role]
  );
  const userId = result.insertId;

  // Create user_settings
  await pool.query(
    "INSERT IGNORE INTO user_settings (user_id, role) VALUES (?, ?)",
    [userId, role]
  );

  console.log(`\n✅ Created ${role}: ${name} (id=${userId})`);
  console.log(`   Email: ${email}`);
  console.log(`   Password: ${password}`);

  // Link to elder if caretaker/doctor
  if ((role === "caretaker" || role === "doctor") && elder_email) {
    const [elders] = await pool.query(
      "SELECT id, name FROM users WHERE email = ? AND role = 'elder' LIMIT 1",
      [elder_email.toLowerCase()]
    );
    if (!elders.length) {
      console.warn(`⚠️  No elder found with email ${elder_email} — account created but not linked`);
      console.warn(`   You can link later from the app Settings page`);
    } else {
      const elder = elders[0];
      await pool.query(
        `INSERT INTO caretaker_links (caretaker_user_id, elder_user_id, role)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE role = VALUES(role)`,
        [userId, elder.id, role]
      );
      console.log(`✅ Linked to elder: ${elder.name} (id=${elder.id})`);
    }
  }

  // If elder, init their ML model via the Health ML Service
  if (role === "elder") {
    try {
      const res = await fetch("http://localhost:5051/user/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user_id: String(userId) }),
      });
      if (res.ok) {
        console.log(`✅ ML model initialized for user ${userId}`);
      }
    } catch {
      console.warn(`⚠️  Health ML Service not running — model will init on first login`);
    }
  }

  console.log(`
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Login at: http://localhost:8080/login
  Email:    ${email}
  Password: ${password}
  Goes to:  ${role === "elder" ? "/dashboard" : "/dashboard/caretaker"}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`);

  await pool.end();
}

run().catch(e => {
  console.error("❌ Error:", e.message);
  process.exit(1);
});
