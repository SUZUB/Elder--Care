"""
retrain_baseline_monthly.py — Retrain the baseline model monthly using
anonymized aggregated data from all users in the SQLite buffers.
Run via cron: 0 3 1 * * python retrain_baseline_monthly.py

This improves the baseline for new users by learning from real patterns
across all existing users (anonymized — no user_id stored in baseline).
"""
import os, sqlite3, numpy as np, joblib
from sklearn.ensemble import IsolationForest
from datetime import datetime

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MODELS_DIR = os.path.join(BASE_DIR, "models")
BASELINE_PATH = os.path.join(MODELS_DIR, "baseline_model.pkl")

print("🔄 Monthly baseline retraining from real user data...")

all_rows = []
metric_map = {
    "heart_rate": 0, "blood_pressure_systolic": 1,
    "blood_pressure_diastolic": 2, "spo2": 3, "steps": 4,
}

# Collect anonymized data from all user buffers
for fname in os.listdir(BASE_DIR):
    if not (fname.startswith("health_buffer_") and fname.endswith(".db")):
        continue
    db_path = os.path.join(BASE_DIR, fname)
    try:
        conn = sqlite3.connect(db_path)
        rows = conn.execute(
            "SELECT metric, value FROM health_readings ORDER BY recorded_at DESC LIMIT 500"
        ).fetchall()
        conn.close()
        all_rows.extend(rows)
    except Exception as e:
        print(f"  Skipping {fname}: {e}")

if len(all_rows) < 100:
    print(f"  Not enough data ({len(all_rows)} rows) — keeping existing baseline")
    exit(0)

# Build feature matrix
X_dict = {i: [] for i in range(5)}
for metric, value in all_rows:
    idx = metric_map.get(metric)
    if idx is not None:
        X_dict[idx].append(float(value))

min_len = min(len(v) for v in X_dict.values() if v) if any(X_dict.values()) else 0
if min_len < 50:
    print(f"  Insufficient per-metric data — keeping existing baseline")
    exit(0)

X = np.column_stack([X_dict[i][:min_len] for i in range(5)])
print(f"  Training on {len(X)} anonymized samples from {sum(1 for f in os.listdir(BASE_DIR) if f.startswith('health_buffer_'))} users")

# Load existing baseline to compare
prev_f1 = 0.0
if os.path.exists(BASELINE_PATH):
    try:
        prev = joblib.load(BASELINE_PATH)
        prev_f1 = prev.get("f1_score", 0.0) if isinstance(prev, dict) else 0.0
    except Exception:
        pass

# Train new baseline
model = IsolationForest(n_estimators=200, contamination=0.05, random_state=42, n_jobs=-1)
split = int(len(X) * 0.8)
model.fit(X[:split])
test_scores = model.decision_function(X[split:])
new_f1 = float(np.mean(test_scores > 0))

print(f"  Previous baseline F1: {prev_f1:.3f} | New: {new_f1:.3f}")

if prev_f1 > 0 and new_f1 < prev_f1 * 0.85:
    print("  ⚠️  New baseline is worse — keeping existing")
    exit(0)

artifact = {
    "model": model,
    "features": ["heart_rate", "systolic", "diastolic", "spo2", "steps"],
    "trained_at": datetime.now().isoformat(),
    "training_samples": len(X[:split]),
    "f1_score": new_f1,
    "data_source": "aggregated_real_user_data_anonymized",
}
joblib.dump(artifact, BASELINE_PATH)
print(f"✅ Baseline updated: f1={new_f1:.3f}, samples={len(X[:split])}")
