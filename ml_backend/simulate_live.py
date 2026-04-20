"""
simulate_live.py — Simulates a real person's smartwatch sending health data
every 30 seconds to the Health ML Service. Run this alongside the main services
to see the caretaker dashboard update in real time.

Usage: python simulate_live.py --user_id 2 --name "Pallab"
"""
import time
import random
import requests
import argparse
from datetime import datetime

parser = argparse.ArgumentParser()
parser.add_argument("--user_id", default="2", help="Elder user ID in MySQL")
parser.add_argument("--name", default="Pallab", help="Elder name for logs")
parser.add_argument("--interval", type=int, default=30, help="Seconds between readings")
parser.add_argument("--anomaly_chance", type=float, default=0.08, help="Chance of anomaly (0-1)")
args = parser.parse_args()

HEALTH_ML_URL = "http://localhost:5051/ingest"
EXPRESS_URL = "http://localhost:3001/api/health/ingest"

# Baseline for this person (realistic elder values)
baseline = {
    "heart_rate":               {"mean": 74,   "std": 6,   "unit": "bpm",   "min": 50,  "max": 110},
    "blood_pressure_systolic":  {"mean": 130,  "std": 8,   "unit": "mmHg",  "min": 100, "max": 180},
    "blood_pressure_diastolic": {"mean": 82,   "std": 5,   "unit": "mmHg",  "min": 60,  "max": 110},
    "spo2":                     {"mean": 97.2, "std": 0.6, "unit": "%",     "min": 90,  "max": 100},
    "steps":                    {"mean": 250,  "std": 80,  "unit": "steps", "min": 0,   "max": 800},  # per 30s window
}

reading_count = 0

def generate_reading(metric, force_anomaly=False):
    b = baseline[metric]
    if force_anomaly:
        # Push value well outside normal range
        if metric == "heart_rate":
            value = random.choice([random.uniform(110, 140), random.uniform(40, 52)])
        elif metric == "blood_pressure_systolic":
            value = random.uniform(155, 175)
        elif metric == "spo2":
            value = random.uniform(88, 92)
        else:
            value = b["mean"] + random.uniform(3, 5) * b["std"]
    else:
        value = random.gauss(b["mean"], b["std"])

    value = round(max(b["min"], min(b["max"], value)), 1)
    return {"metric": metric, "value": value, "unit": b["unit"]}

def send_reading(metric, value, unit):
    payload = {
        "user_id": args.user_id,
        "source": "ble",
        "metric": metric,
        "value": value,
        "unit": unit,
        "recorded_at": datetime.now().isoformat(),
    }
    # Try Health ML Service first (real-time anomaly detection)
    try:
        r = requests.post(HEALTH_ML_URL, json=payload, timeout=3)
        result = r.json()
        alert = "🚨 ALERT" if result.get("alert_sent") else "✓"
        score = result.get("anomaly_score", 0)
        conf = result.get("confidence", "?")
        print(f"  {alert} {metric:35s} = {value:7.1f} {unit:6s} | score={score:.2f} | {conf}")
        return result
    except Exception as e:
        # Fallback to Express
        try:
            requests.post(EXPRESS_URL, json=payload, timeout=3)
            print(f"  ✓ {metric:35s} = {value:7.1f} {unit:6s} (via Express fallback)")
        except Exception:
            print(f"  ✗ Failed to send {metric}: {e}")
    return {}

print(f"🫀 Live simulator started for {args.name} (user_id={args.user_id})")
print(f"   Sending readings every {args.interval}s | anomaly chance: {args.anomaly_chance*100:.0f}%")
print(f"   Press Ctrl+C to stop\n")

metrics_cycle = list(baseline.keys())

while True:
    reading_count += 1
    now = datetime.now().strftime("%H:%M:%S")
    force_anomaly = random.random() < args.anomaly_chance

    if force_anomaly:
        print(f"\n[{now}] Reading #{reading_count} ⚠️  SIMULATING ANOMALY")
        # Pick a dramatic metric for the anomaly
        anomaly_metric = random.choice(["heart_rate", "blood_pressure_systolic", "spo2"])
        r = generate_reading(anomaly_metric, force_anomaly=True)
        send_reading(r["metric"], r["value"], r["unit"])
    else:
        print(f"\n[{now}] Reading #{reading_count} — normal")

    # Always send heart rate and BP
    for metric in ["heart_rate", "blood_pressure_systolic", "blood_pressure_diastolic", "spo2"]:
        if force_anomaly and metric == anomaly_metric:
            continue  # already sent above
        r = generate_reading(metric)
        send_reading(r["metric"], r["value"], r["unit"])

    # Steps every other reading
    if reading_count % 2 == 0:
        r = generate_reading("steps")
        send_reading(r["metric"], r["value"], r["unit"])

    time.sleep(args.interval)
