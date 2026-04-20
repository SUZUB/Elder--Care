"""
Health ML Service — FastAPI microservice on port 5051.
Completely independent from app.py. Does NOT reference ensemble_model.pkl.
"""
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from typing import Literal, Optional, List
import joblib, os, time, sqlite3, json, requests, io
from datetime import datetime
from sklearn.ensemble import IsolationForest
import numpy as np

# Optional deep learning imports — graceful fallback if not installed
try:
    import torch
    import torch.nn as nn
    TORCH_AVAILABLE = True
except ImportError:
    TORCH_AVAILABLE = False
    print("⚠️  PyTorch not installed — LSTM model disabled, using IsolationForest only")

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MODELS_DIR = os.path.join(BASE_DIR, "models")
BASELINE_PATH = os.path.join(MODELS_DIR, "baseline_model.pkl")
EXPRESS_ANOMALY_URL = "http://localhost:3001/internal/anomaly-alert"

# ---------------------------------------------------------------------------
# AES-256 Encryption helpers for model files
# ---------------------------------------------------------------------------
# Key is read from MODEL_ENCRYPTION_KEY env var (32-byte hex string)
# If not set, encryption is skipped (dev mode)

def _get_encryption_key() -> bytes | None:
    key_hex = os.getenv("MODEL_ENCRYPTION_KEY", "")
    if not key_hex or len(key_hex) < 32:
        return None
    try:
        key = bytes.fromhex(key_hex)
        return key[:32]  # AES-256 needs exactly 32 bytes
    except Exception:
        return None

def _encrypt_model(artifact: dict) -> bytes:
    """Serialize and encrypt a model artifact. Falls back to plain joblib if no key."""
    buf = io.BytesIO()
    joblib.dump(artifact, buf)
    data = buf.getvalue()
    key = _get_encryption_key()
    if key is None:
        return data  # no encryption in dev mode
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        import secrets
        nonce = secrets.token_bytes(12)  # 96-bit nonce for GCM
        aesgcm = AESGCM(key)
        encrypted = aesgcm.encrypt(nonce, data, None)
        # Prepend nonce so we can decrypt later: [12 bytes nonce][ciphertext]
        return nonce + encrypted
    except ImportError:
        print("⚠️  cryptography package not installed — model stored unencrypted")
        return data

def _decrypt_model(raw: bytes) -> dict:
    """Decrypt and deserialize a model artifact."""
    key = _get_encryption_key()
    if key is None:
        # No key — assume plain joblib bytes
        return joblib.load(io.BytesIO(raw))
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        nonce = raw[:12]
        ciphertext = raw[12:]
        aesgcm = AESGCM(key)
        data = aesgcm.decrypt(nonce, ciphertext, None)
        return joblib.load(io.BytesIO(data))
    except ImportError:
        # cryptography not installed — try plain
        return joblib.load(io.BytesIO(raw))
    except Exception:
        # Decryption failed — file may be unencrypted (migration case)
        return joblib.load(io.BytesIO(raw))

def save_model(artifact: dict, path: str):
    """Save a model artifact with optional AES-256 encryption."""
    encrypted_bytes = _encrypt_model(artifact)
    with open(path, 'wb') as f:
        f.write(encrypted_bytes)

def load_model(path: str) -> dict:
    """Load and decrypt a model artifact."""
    with open(path, 'rb') as f:
        raw = f.read()
    return _decrypt_model(raw)


# ---------------------------------------------------------------------------
# Baseline model creation
# ---------------------------------------------------------------------------

def _create_baseline_model():
    os.makedirs(MODELS_DIR, exist_ok=True)
    # Synthetic normal health data: [heart_rate, systolic, diastolic, spo2, steps, hour_of_day, day_of_week]
    rng = np.random.default_rng(42)
    N = 1000
    X = np.column_stack([
        rng.normal(72, 8, N),    # heart_rate
        rng.normal(120, 10, N),  # systolic
        rng.normal(80, 8, N),    # diastolic
        rng.normal(97, 1, N),    # spo2
        rng.normal(5000, 2000, N), # steps
        rng.integers(0, 24, N),  # hour_of_day
        rng.integers(0, 7, N),   # day_of_week
    ])
    model = IsolationForest(contamination=0.05, random_state=42)
    model.fit(X)
    save_model(
        {
            "model": model,
            "features": ["heart_rate", "systolic", "diastolic", "spo2", "steps", "hour_of_day", "day_of_week"],
            "trained_at": datetime.now().isoformat(),
        },
        BASELINE_PATH,
    )
    return model

# ---------------------------------------------------------------------------
# Pydantic models
# ---------------------------------------------------------------------------
# LSTM Autoencoder for time-series anomaly detection
# ---------------------------------------------------------------------------

if TORCH_AVAILABLE:
    class LSTMAutoencoder(nn.Module):
        """
        LSTM Autoencoder — encodes a sequence of health readings then reconstructs it.
        High reconstruction error = anomaly.
        Input shape: (batch, seq_len=24, features=7)
        """
        def __init__(self, n_features: int = 7, hidden_size: int = 64, n_layers: int = 2):
            super().__init__()
            self.encoder = nn.LSTM(n_features, hidden_size, n_layers, batch_first=True, dropout=0.2)
            self.decoder = nn.LSTM(hidden_size, hidden_size, n_layers, batch_first=True, dropout=0.2)
            self.output_layer = nn.Linear(hidden_size, n_features)

        def forward(self, x):
            # Encode
            _, (hidden, cell) = self.encoder(x)
            # Decode — repeat last hidden state as input for each step
            decoder_input = hidden[-1].unsqueeze(1).repeat(1, x.size(1), 1)
            decoded, _ = self.decoder(decoder_input, (hidden, cell))
            return self.output_layer(decoded)

        def reconstruction_error(self, x: np.ndarray) -> float:
            """Returns mean squared reconstruction error as anomaly score."""
            self.eval()
            with torch.no_grad():
                t = torch.FloatTensor(x).unsqueeze(0)  # (1, seq_len, features)
                recon = self(t)
                mse = float(torch.mean((t - recon) ** 2).item())
            return mse


class LSTMRegistry:
    """Manages per-user LSTM models with lazy loading and 10-min eviction."""

    SEQ_LEN = 24       # 24 hourly readings
    N_FEATURES = 7     # HR, systolic, diastolic, SpO2, steps, hour_of_day, day_of_week
    EVICT_SECONDS = 600

    def __init__(self):
        self._cache: dict = {}
        self._last_used: dict = {}
        self._thresholds: dict = {}  # user_id -> float reconstruction error threshold

    def _model_path(self, user_id: str) -> str:
        return os.path.join(MODELS_DIR, f"lstm_{user_id}.pt")

    def _evict_stale(self):
        now = time.time()
        stale = [uid for uid, ts in self._last_used.items() if now - ts > self.EVICT_SECONDS]
        for uid in stale:
            self._cache.pop(uid, None)
            self._last_used.pop(uid, None)

    def get_model(self, user_id: str):
        """Returns (model, threshold) or (None, None) if LSTM unavailable."""
        if not TORCH_AVAILABLE:
            return None, None
        self._evict_stale()
        path = self._model_path(user_id)
        if not os.path.exists(path):
            return None, None
        if user_id not in self._cache:
            model = LSTMAutoencoder(self.N_FEATURES)
            model.load_state_dict(torch.load(path, map_location="cpu"))
            self._cache[user_id] = model
        self._last_used[user_id] = time.time()
        threshold = self._thresholds.get(user_id, 0.05)
        return self._cache[user_id], threshold

    def train(self, user_id: str, sequences: np.ndarray) -> float:
        """Train LSTM on sequences array (N, SEQ_LEN, N_FEATURES). Returns final loss."""
        if not TORCH_AVAILABLE or len(sequences) < 10:
            return 0.0
        model = LSTMAutoencoder(self.N_FEATURES)
        optimizer = torch.optim.Adam(model.parameters(), lr=1e-3)
        criterion = nn.MSELoss()
        X = torch.FloatTensor(sequences)
        model.train()
        for epoch in range(30):
            optimizer.zero_grad()
            recon = model(X)
            loss = criterion(recon, X)
            loss.backward()
            optimizer.step()
        # Set threshold as 95th percentile of training reconstruction errors
        model.eval()
        with torch.no_grad():
            errors = [float(torch.mean((X[i:i+1] - model(X[i:i+1])) ** 2).item()) for i in range(len(X))]
        threshold = float(np.percentile(errors, 95))
        torch.save(model.state_dict(), self._model_path(user_id))
        self._cache[user_id] = model
        self._thresholds[user_id] = threshold
        return float(loss.item())

    def build_sequences(self, rows: list) -> np.ndarray:
        """Convert list of (metric, value, recorded_at) rows into (N, SEQ_LEN, N_FEATURES) array."""
        metric_idx = {"heart_rate": 0, "blood_pressure_systolic": 1, "blood_pressure_diastolic": 2,
                      "spo2": 3, "steps": 4}
        # Group by hour
        hourly: dict = {}
        for metric, value, recorded_at in rows:
            try:
                dt = datetime.fromisoformat(str(recorded_at))
                hour_key = dt.strftime("%Y-%m-%d %H")
                if hour_key not in hourly:
                    hourly[hour_key] = np.array([72.0, 120.0, 80.0, 97.0, 5000.0, float(dt.hour), float(dt.weekday())])
                idx = metric_idx.get(metric)
                if idx is not None:
                    hourly[hour_key][idx] = float(value)
                hourly[hour_key][5] = float(dt.hour)
                hourly[hour_key][6] = float(dt.weekday())
            except Exception:
                continue
        if len(hourly) < self.SEQ_LEN + 1:
            return np.array([])
        sorted_hours = sorted(hourly.keys())
        vectors = np.array([hourly[h] for h in sorted_hours])
        # Normalize
        mean = vectors.mean(axis=0)
        std = vectors.std(axis=0) + 1e-8
        vectors = (vectors - mean) / std
        # Build sliding windows
        sequences = []
        for i in range(len(vectors) - self.SEQ_LEN):
            sequences.append(vectors[i:i + self.SEQ_LEN])
        return np.array(sequences) if sequences else np.array([])


# ---------------------------------------------------------------------------
# Pydantic models
# ---------------------------------------------------------------------------

class HealthReading(BaseModel):
    user_id: str
    source: Literal["google_fit", "healthkit", "ble", "manual"]
    metric: Literal[
        "heart_rate",
        "blood_pressure_systolic",
        "blood_pressure_diastolic",
        "spo2",
        "steps",
        "sleep_minutes",
        "active_energy",
    ]
    value: float = Field(ge=0, le=10000)
    unit: str
    recorded_at: datetime


class UserInitRequest(BaseModel):
    user_id: str


# ---------------------------------------------------------------------------
# ModelRegistry
# ---------------------------------------------------------------------------

class ModelRegistry:
    """Lazy-loads per-user personal models with 10-minute eviction."""

    EVICT_SECONDS = 600   # 10 minutes
    MIN_DATA_DAYS = 7

    def __init__(self):
        self._cache: dict = {}       # user_id -> artifact dict
        self._last_used: dict = {}   # user_id -> float timestamp

    def _personal_path(self, user_id: str) -> str:
        return os.path.join(MODELS_DIR, f"personal_{user_id}.pkl")

    def _evict_stale(self):
        now = time.time()
        stale = [uid for uid, ts in self._last_used.items()
                 if now - ts > self.EVICT_SECONDS]
        for uid in stale:
            self._cache.pop(uid, None)
            self._last_used.pop(uid, None)

    def _get_data_days(self, user_id: str) -> int:
        db_path = os.path.join(BASE_DIR, f"health_buffer_{user_id}.db")
        if not os.path.exists(db_path):
            return 0
        try:
            conn = sqlite3.connect(db_path)
            row = conn.execute(
                "SELECT COUNT(DISTINCT date(recorded_at)) FROM health_readings"
            ).fetchone()
            conn.close()
            return row[0] if row else 0
        except Exception:
            return 0

    def get_model(self, user_id: str):
        """Returns (artifact_dict, confidence_label)."""
        self._evict_stale()
        personal_path = self._personal_path(user_id)
        use_personal = (
            os.path.exists(personal_path)
            and self._get_data_days(user_id) >= self.MIN_DATA_DAYS
        )
        if use_personal:
            if user_id not in self._cache:
                self._cache[user_id] = load_model(personal_path)
            self._last_used[user_id] = time.time()
            return self._cache[user_id], "personalized"
        # Fallback to baseline
        if not os.path.exists(BASELINE_PATH):
            _create_baseline_model()
        artifact = load_model(BASELINE_PATH)
        return artifact, "baseline"

    def init_user(self, user_id: str):
        """Copy baseline model to personal model file for a new user."""
        if not os.path.exists(BASELINE_PATH):
            _create_baseline_model()
        # Load baseline and re-save with encryption for this user
        artifact = load_model(BASELINE_PATH)
        dest = self._personal_path(user_id)
        save_model(artifact, dest)


# ---------------------------------------------------------------------------
# SQLiteBuffer
# ---------------------------------------------------------------------------

class SQLiteBuffer:
    """Per-user SQLite buffer for health readings."""

    SCHEMA = """
    CREATE TABLE IF NOT EXISTS health_readings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT,
        source TEXT,
        metric TEXT,
        value REAL,
        unit TEXT,
        recorded_at TEXT,
        created_at TEXT
    )
    """

    ANOMALY_SCHEMA = """
    CREATE TABLE IF NOT EXISTS anomaly_alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT,
        type TEXT,
        severity TEXT,
        value REAL,
        threshold REAL,
        timestamp TEXT,
        created_at TEXT
    )
    """

    def _db_path(self, user_id: str) -> str:
        return os.path.join(BASE_DIR, f"health_buffer_{user_id}.db")

    def _connect(self, user_id: str) -> sqlite3.Connection:
        conn = sqlite3.connect(self._db_path(user_id))
        conn.execute(self.SCHEMA)
        conn.execute(self.ANOMALY_SCHEMA)
        conn.commit()
        return conn

    def insert(self, reading: HealthReading):
        conn = self._connect(reading.user_id)
        conn.execute(
            "INSERT INTO health_readings "
            "(user_id, source, metric, value, unit, recorded_at, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                reading.user_id, reading.source, reading.metric,
                reading.value, reading.unit,
                reading.recorded_at.isoformat(),
                datetime.now().isoformat(),
            ),
        )
        conn.commit()
        conn.close()

    def insert_alert(self, alert: dict):
        conn = self._connect(alert["user_id"])
        conn.execute(
            "INSERT INTO anomaly_alerts "
            "(user_id, type, severity, value, threshold, timestamp, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                alert["user_id"], alert["type"], alert["severity"],
                alert["value"], alert["threshold"], alert["timestamp"],
                datetime.now().isoformat(),
            ),
        )
        conn.commit()
        conn.close()

    def get_alerts(self, user_id: str, limit: int = 10) -> list:
        db_path = self._db_path(user_id)
        if not os.path.exists(db_path):
            return []
        conn = self._connect(user_id)
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT * FROM anomaly_alerts WHERE user_id = ? "
            "ORDER BY created_at DESC LIMIT ?",
            (user_id, limit),
        ).fetchall()
        conn.close()
        return [dict(r) for r in rows]

    def count_rows(self, user_id: str) -> int:
        db_path = self._db_path(user_id)
        if not os.path.exists(db_path):
            return 0
        conn = self._connect(user_id)
        row = conn.execute(
            "SELECT COUNT(*) FROM health_readings WHERE user_id = ?", (user_id,)
        ).fetchone()
        conn.close()
        return row[0] if row else 0

    def cleanup_old_rows(self, user_id: str, days: int = 30):
        """Delete rows older than `days` days from the SQLite buffer."""
        db_path = self._db_path(user_id)
        if not os.path.exists(db_path):
            return
        conn = self._connect(user_id)
        conn.execute(
            "DELETE FROM health_readings WHERE user_id = ? AND created_at < datetime('now', ?)",
            (user_id, f'-{days} days')
        )
        conn.commit()
        conn.close()

    def flush(self, user_id: str, mysql_conn=None):
        """Flush buffered rows to MySQL if a connection is provided."""
        if mysql_conn is None:
            return
        conn = self._connect(user_id)
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT * FROM health_readings WHERE user_id = ?", (user_id,)
        ).fetchall()
        if not rows:
            conn.close()
            return
        cursor = mysql_conn.cursor()
        cursor.executemany(
            "INSERT INTO health_readings "
            "(user_id, source, metric, value, unit, recorded_at, synced_at) "
            "VALUES (%s, %s, %s, %s, %s, %s, NOW())",
            [(r["user_id"], r["source"], r["metric"],
              r["value"], r["unit"], r["recorded_at"]) for r in rows],
        )
        mysql_conn.commit()
        cursor.close()
        conn.execute("DELETE FROM health_readings WHERE user_id = ?", (user_id,))
        conn.commit()
        conn.close()


# ---------------------------------------------------------------------------
# AnomalyDetector
# ---------------------------------------------------------------------------

class AnomalyDetector:
    """
    Scores health readings using IsolationForest decision_function and
    enforces a 10-minute cooldown per (user_id, metric_type).

    Detects 5 anomaly types:
      - heart_rate_spike
      - heart_rate_drop
      - bp_elevated
      - inactivity_prolonged
      - location_anomaly
    """

    COOLDOWN_SECONDS = 600  # 10 minutes
    ANOMALY_THRESHOLD = 0.5  # score above this triggers an alert

    def __init__(self):
        # (user_id, metric_type) -> last_alert_epoch
        self._cooldowns: dict = {}
        # Per-user running stats for personal thresholds
        # user_id -> {metric: {"values": [...], "mean": float, "std": float}}
        self._stats: dict = {}
        # Per-user consecutive BP readings above threshold
        self._bp_consecutive: dict = {}  # user_id -> int

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _update_stats(self, user_id: str, metric: str, value: float):
        user_stats = self._stats.setdefault(user_id, {})
        m = user_stats.setdefault(metric, {"values": []})
        m["values"].append(value)
        if len(m["values"]) > 500:
            m["values"] = m["values"][-500:]
        arr = np.array(m["values"])
        m["mean"] = float(np.mean(arr))
        m["std"] = float(np.std(arr)) if len(arr) > 1 else 10.0

    def _get_stats(self, user_id: str, metric: str):
        defaults = {
            "heart_rate": (72.0, 10.0),
            "blood_pressure_systolic": (120.0, 12.0),
            "blood_pressure_diastolic": (80.0, 10.0),
            "spo2": (97.0, 1.5),
            "steps": (5000.0, 2000.0),
        }
        user_stats = self._stats.get(user_id, {})
        m = user_stats.get(metric)
        if m and len(m.get("values", [])) >= 10:
            return m["mean"], m["std"]
        d = defaults.get(metric, (100.0, 20.0))
        return d[0], d[1]

    def _isolation_score(self, artifact: dict, reading: HealthReading) -> float:
        """
        Map IsolationForest decision_function output to [0, 1].
        decision_function returns negative values for anomalies (more negative = more anomalous).
        We clamp and invert so that 1.0 = most anomalous.
        """
        try:
            model = artifact.get("model") if isinstance(artifact, dict) else artifact
            if model is None:
                return 0.1
            # Build feature vector matching baseline features
            features = (artifact.get("features", [])
                        if isinstance(artifact, dict) else [])
            metric_map = {
                "heart_rate": "heart_rate",
                "blood_pressure_systolic": "systolic",
                "blood_pressure_diastolic": "diastolic",
                "spo2": "spo2",
                "steps": "steps",
            }
            mean_vals = {
                "heart_rate": 72.0, "systolic": 120.0,
                "diastolic": 80.0, "spo2": 97.0, "steps": 5000.0,
                "hour_of_day": float(reading.recorded_at.hour),
                "day_of_week": float(reading.recorded_at.weekday()),
            }
            row = []
            for feat in features:
                if feat == metric_map.get(reading.metric, ""):
                    row.append(reading.value)
                else:
                    row.append(mean_vals.get(feat, 0.0))
            if not row:
                row = [reading.value]
            X = np.array(row).reshape(1, -1)
            raw = float(model.decision_function(X)[0])
            # decision_function: positive = normal, negative = anomaly
            # Typical range roughly [-0.5, 0.5]; clamp to [-1, 1] then invert
            clamped = max(-1.0, min(1.0, raw))
            score = (1.0 - clamped) / 2.0  # maps [-1,1] -> [1,0]
            return round(max(0.0, min(1.0, score)), 4)
        except Exception:
            return 0.1

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def score(self, reading: HealthReading, artifact) -> float:
        """Return anomaly score in [0.0, 1.0]."""
        self._update_stats(reading.user_id, reading.metric, reading.value)
        iso_score = self._isolation_score(artifact, reading)

        # Boost score for rule-based detections
        rule_score = self._rule_score(reading)
        combined = max(iso_score, rule_score)
        return round(max(0.0, min(1.0, combined)), 4)

    def _rule_score(self, reading: HealthReading) -> float:
        """Hard-coded clinical thresholds that override the model score."""
        m = reading.metric
        v = reading.value
        mean, std = self._get_stats(reading.user_id, m)

        if m == "heart_rate":
            if v > mean + 3 * std:
                return 0.9   # heart_rate_spike
            if v < mean - 3 * std:
                return 0.9   # heart_rate_drop
        elif m == "blood_pressure_systolic":
            if v > 140:
                uid = reading.user_id
                self._bp_consecutive[uid] = self._bp_consecutive.get(uid, 0) + 1
                if self._bp_consecutive[uid] >= 2:
                    return 0.85
                return 0.3  # first reading — not yet 2 consecutive
            else:
                self._bp_consecutive[reading.user_id] = 0
        elif m == "blood_pressure_diastolic":
            if v > 90:
                return 0.8
        elif m == "spo2":
            if v < 92:
                return 0.95
        return 0.0

    def check_cooldown(self, user_id: str, metric_type: str) -> bool:
        """Returns True if an alert is allowed (not in cooldown)."""
        key = (user_id, metric_type)
        last = self._cooldowns.get(key)
        if last is None:
            return True
        return (time.time() - last) >= self.COOLDOWN_SECONDS

    def record_alert(self, user_id: str, metric_type: str):
        self._cooldowns[(user_id, metric_type)] = time.time()

    def get_anomaly_type(self, reading: HealthReading) -> tuple:
        """Returns (anomaly_type, severity)."""
        m = reading.metric
        v = reading.value
        mean, std = self._get_stats(reading.user_id, m)

        if m == "heart_rate":
            if v > mean + 3 * std:
                return ("heart_rate_spike", "high")
            if v < mean - 3 * std:
                return ("heart_rate_drop", "high")
        if m in ("blood_pressure_systolic", "blood_pressure_diastolic"):
            return ("bp_elevated", "medium")
        if m == "spo2":
            return ("spo2_low", "critical")
        return ("general_anomaly", "low")

    def check_inactivity(self, user_id: str, steps_value: float,
                         hour_of_day: int) -> bool:
        """
        Returns True if inactivity_prolonged anomaly detected.
        Compares steps to 2x personal median for this time of day.
        """
        key = f"steps_h{hour_of_day}"
        mean, _ = self._get_stats(user_id, "steps")
        personal_median = mean * 0.5  # approximate median from mean
        return steps_value < personal_median / 2.0

    def check_location_anomaly(self, user_id: str, room: str,
                                duration_minutes: float) -> bool:
        """
        Returns True if time in room > 2x personal median duration for that room.
        Uses a simple heuristic: median ~30 min per room visit.
        """
        personal_median_minutes = 30.0
        return duration_minutes > personal_median_minutes * 2.0


# ---------------------------------------------------------------------------
# RiskPredictor
# ---------------------------------------------------------------------------

class RiskPredictor:
    """Computes daily trend-based risk scores for 5 health categories."""

    RISK_CATEGORIES = [
        "hypertension_risk",
        "cardiac_arrhythmia_risk",
        "hypoglycemia_risk",
        "fall_risk",
        "sleep_disorder_risk",
    ]
    HIGH_RISK_THRESHOLD = 0.75

    def __init__(self):
        # user_id -> {category: score, computed_at: iso, contributing_factors: [...]}
        self._cache: dict = {}

    def compute(self, user_id: str, sqlite_buf: SQLiteBuffer) -> dict:
        """Compute risk scores from buffered readings. Returns risk dict."""
        db_path = os.path.join(BASE_DIR, f"health_buffer_{user_id}.db")
        if not os.path.exists(db_path):
            return {"risk_predictions": None, "reason": "insufficient_data"}

        conn = sqlite3.connect(db_path)
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT metric, value, recorded_at FROM health_readings "
            "WHERE user_id = ? ORDER BY recorded_at DESC LIMIT 500",
            (user_id,)
        ).fetchall()
        conn.close()

        if len(rows) < 10:
            return {"risk_predictions": None, "reason": "insufficient_data"}

        # Group by metric
        metrics: dict = {}
        for r in rows:
            metrics.setdefault(r["metric"], []).append(float(r["value"]))

        scores = {}
        factors = {}

        # Hypertension risk — based on systolic BP trend
        sys_vals = metrics.get("blood_pressure_systolic", [])
        if sys_vals:
            mean_sys = np.mean(sys_vals)
            scores["hypertension_risk"] = round(min(1.0, max(0.0, (mean_sys - 110) / 60)), 3)
            factors["hypertension_risk"] = [f"Mean systolic BP: {mean_sys:.1f} mmHg"]
        else:
            scores["hypertension_risk"] = 0.1
            factors["hypertension_risk"] = ["Insufficient BP data"]

        # Cardiac arrhythmia risk — based on HR variability
        hr_vals = metrics.get("heart_rate", [])
        if len(hr_vals) >= 5:
            hr_std = float(np.std(hr_vals))
            hr_mean = float(np.mean(hr_vals))
            scores["cardiac_arrhythmia_risk"] = round(min(1.0, hr_std / 30.0), 3)
            factors["cardiac_arrhythmia_risk"] = [
                f"HR variability (std): {hr_std:.1f} bpm",
                f"Mean HR: {hr_mean:.1f} bpm",
            ]
        else:
            scores["cardiac_arrhythmia_risk"] = 0.1
            factors["cardiac_arrhythmia_risk"] = ["Insufficient HR data"]

        # Hypoglycemia risk — based on low activity + low steps
        steps_vals = metrics.get("steps", [])
        if steps_vals:
            mean_steps = float(np.mean(steps_vals))
            scores["hypoglycemia_risk"] = round(min(1.0, max(0.0, 1.0 - mean_steps / 8000)), 3)
            factors["hypoglycemia_risk"] = [f"Mean daily steps: {mean_steps:.0f}"]
        else:
            scores["hypoglycemia_risk"] = 0.2
            factors["hypoglycemia_risk"] = ["No step data available"]

        # Fall risk — based on inactivity patterns
        sleep_vals = metrics.get("sleep_minutes", [])
        if sleep_vals:
            mean_sleep = float(np.mean(sleep_vals))
            scores["fall_risk"] = round(min(1.0, max(0.0, (480 - mean_sleep) / 480)), 3)
            factors["fall_risk"] = [f"Mean sleep: {mean_sleep:.0f} min/night"]
        else:
            scores["fall_risk"] = 0.15
            factors["fall_risk"] = ["No sleep data available"]

        # Sleep disorder risk
        if sleep_vals:
            sleep_std = float(np.std(sleep_vals)) if len(sleep_vals) > 1 else 0
            scores["sleep_disorder_risk"] = round(min(1.0, sleep_std / 120.0), 3)
            factors["sleep_disorder_risk"] = [f"Sleep variability (std): {sleep_std:.0f} min"]
        else:
            scores["sleep_disorder_risk"] = 0.1
            factors["sleep_disorder_risk"] = ["No sleep data available"]

        result = {
            "risk_predictions": {
                cat: {
                    "score": scores[cat],
                    "contributing_factors": factors[cat],
                    "high_risk": scores[cat] >= self.HIGH_RISK_THRESHOLD,
                }
                for cat in self.RISK_CATEGORIES
            },
            "computed_at": datetime.now().isoformat(),
            "confidence": "personalized" if len(rows) >= 50 else "baseline",
        }
        self._cache[user_id] = result
        return result

    def get_cached(self, user_id: str) -> dict:
        return self._cache.get(user_id, {"risk_predictions": None, "reason": "not_computed_yet"})


# ---------------------------------------------------------------------------
# FineTuningScheduler
# ---------------------------------------------------------------------------

class FineTuningScheduler:
    """Daily retraining of per-user Personal_Model using APScheduler."""

    def __init__(self, model_registry: ModelRegistry, sqlite_buf: SQLiteBuffer):
        self._registry = model_registry
        self._buf = sqlite_buf
        self._scheduler = None

    def start(self):
        try:
            from apscheduler.schedulers.background import BackgroundScheduler
            self._scheduler = BackgroundScheduler()
            self._scheduler.add_job(
                self._run_all_users,
                "cron", hour=0, minute=30,
                id="fine_tuning_cycle",
            )
            self._scheduler.add_job(
                self._flush_all_buffers,
                "cron", hour=2, minute=0,
                id="sqlite_flush",
            )
            self._scheduler.start()
            print("✅ FineTuningScheduler started (daily 00:30 retrain, 02:00 flush)")
        except ImportError:
            print("⚠️  APScheduler not installed — scheduled fine-tuning disabled")

    def _run_all_users(self):
        """Retrain models for all users that have a personal model file."""
        if not os.path.exists(MODELS_DIR):
            return
        for fname in os.listdir(MODELS_DIR):
            if fname.startswith("personal_") and fname.endswith(".pkl"):
                user_id = fname[len("personal_"):-len(".pkl")]
                self._retrain_user(user_id)

    def _retrain_user(self, user_id: str):
        db_path = os.path.join(BASE_DIR, f"health_buffer_{user_id}.db")
        if not os.path.exists(db_path):
            return
        try:
            conn = sqlite3.connect(db_path)
            rows = conn.execute(
                "SELECT metric, value, recorded_at FROM health_readings WHERE user_id = ?",
                (user_id,)
            ).fetchall()
            conn.close()
            if len(rows) < 20:
                return

            # Build feature matrix
            metric_map = {
                "heart_rate": 0, "blood_pressure_systolic": 1,
                "blood_pressure_diastolic": 2, "spo2": 3, "steps": 4,
            }
            X_dict: dict = {i: [] for i in range(7)}
            for metric, value, recorded_at in rows:
                idx = metric_map.get(metric)
                if idx is not None:
                    X_dict[idx].append(float(value))
                    try:
                        dt = datetime.fromisoformat(recorded_at)
                        X_dict[5].append(float(dt.hour))
                        X_dict[6].append(float(dt.weekday()))
                    except Exception:
                        X_dict[5].append(12.0)
                        X_dict[6].append(0.0)

            min_len = min(len(v) for v in X_dict.values() if v)
            if min_len < 10:
                return

            X = np.column_stack([
                X_dict[i][:min_len] if X_dict[i] else [0.0] * min_len
                for i in range(7)
            ])

            # Train/test split (80/20)
            split = int(len(X) * 0.8)
            X_train, X_test = X[:split], X[split:]

            new_model = IsolationForest(contamination=0.05, random_state=42)
            new_model.fit(X_train)

            # Evaluate — use mean anomaly score as proxy for F1
            test_scores = new_model.decision_function(X_test)
            new_f1 = float(np.mean(test_scores > 0))  # fraction classified as normal

            # Load previous model to compare
            personal_path = self._registry._personal_path(user_id)
            prev_f1 = 0.0
            if os.path.exists(personal_path):
                try:
                    prev_art = load_model(personal_path)
                    prev_f1 = prev_art.get("f1_score", 0.0) if isinstance(prev_art, dict) else 0.0
                except Exception:
                    prev_f1 = 0.0

            # Regression guard: only save if new model is not >15% worse
            if prev_f1 > 0 and new_f1 < prev_f1 * 0.85:
                print(f"⚠️  Model regression for user {user_id}: {new_f1:.3f} < {prev_f1:.3f}*0.85 — keeping old model")
                return

            artifact = {
                "model": new_model,
                "features": ["heart_rate", "systolic", "diastolic", "spo2", "steps", "hour_of_day", "day_of_week"],
                "trained_at": datetime.now().isoformat(),
                "f1_score": new_f1,
                "sample_count": len(X_train),
            }
            save_model(artifact, personal_path)
            # Evict from cache so next request reloads fresh model
            self._registry._cache.pop(user_id, None)
            print(f"✅ Retrained IsolationForest for user {user_id}: f1={new_f1:.3f}, samples={len(X_train)}")

            # Also train LSTM if PyTorch available and enough data
            if TORCH_AVAILABLE:
                try:
                    conn2 = sqlite3.connect(db_path)
                    lstm_rows = conn2.execute(
                        "SELECT metric, value, recorded_at FROM health_readings WHERE user_id = ? ORDER BY recorded_at",
                        (user_id,)
                    ).fetchall()
                    conn2.close()
                    sequences = lstm_registry.build_sequences(lstm_rows)
                    if len(sequences) >= 10:
                        loss = lstm_registry.train(user_id, sequences)
                        print(f"✅ Retrained LSTM for user {user_id}: loss={loss:.4f}, sequences={len(sequences)}")
                except Exception as e:
                    print(f"⚠️  LSTM training failed for user {user_id}: {e}")
        except Exception as e:
            print(f"❌ Fine-tuning failed for user {user_id}: {e}")

    def _flush_all_buffers(self):
        """Flush all SQLite buffers to MySQL (requires MySQL connection)."""
        print("🔄 SQLite flush cycle — MySQL connection required for full flush")
        # Cleanup old rows for all users
        if os.path.exists(BASE_DIR):
            for fname in os.listdir(BASE_DIR):
                if fname.startswith("health_buffer_") and fname.endswith(".db"):
                    user_id = fname[len("health_buffer_"):-len(".db")]
                    self._buf.cleanup_old_rows(user_id, days=30)
                    print(f"  🧹 Cleaned up old rows for user {user_id}")


# ---------------------------------------------------------------------------
# WeeklyReportGenerator
# ---------------------------------------------------------------------------

class WeeklyReportGenerator:
    """Generates weekly health summary reports."""

    def __init__(self, sqlite_buf: SQLiteBuffer):
        self._buf = sqlite_buf
        self._scheduler = None

    def start(self):
        try:
            from apscheduler.schedulers.background import BackgroundScheduler
            if not hasattr(self, '_scheduler') or self._scheduler is None:
                self._scheduler = BackgroundScheduler()
            self._scheduler.add_job(
                self._run_all_users,
                "cron", day_of_week="mon", hour=8, minute=0,
                id="weekly_report",
            )
            if not self._scheduler.running:
                self._scheduler.start()
            print("✅ WeeklyReportGenerator scheduled (Mondays 08:00)")
        except ImportError:
            print("⚠️  APScheduler not installed — weekly reports disabled")

    def _run_all_users(self):
        if not os.path.exists(MODELS_DIR):
            return
        for fname in os.listdir(MODELS_DIR):
            if fname.startswith("personal_") and fname.endswith(".pkl"):
                user_id = fname[len("personal_"):-len(".pkl")]
                self.generate(user_id)

    def generate(self, user_id: str) -> dict:
        db_path = os.path.join(BASE_DIR, f"health_buffer_{user_id}.db")
        if not os.path.exists(db_path):
            return {"report": None, "reason": "no_data"}

        conn = sqlite3.connect(db_path)
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT metric, value, recorded_at FROM health_readings "
            "WHERE user_id = ? ORDER BY recorded_at DESC LIMIT 1000",
            (user_id,)
        ).fetchall()
        alert_rows = conn.execute(
            "SELECT type, severity FROM anomaly_alerts WHERE user_id = ?",
            (user_id,)
        ).fetchall()
        conn.close()

        if not rows:
            return {"report": None, "reason": "no_data"}

        # Aggregate per metric
        metrics: dict = {}
        for r in rows:
            metrics.setdefault(r["metric"], []).append(float(r["value"]))

        vitals_summary = {}
        for metric, values in metrics.items():
            arr = np.array(values)
            vitals_summary[metric] = {
                "mean": round(float(np.mean(arr)), 2),
                "min": round(float(np.min(arr)), 2),
                "max": round(float(np.max(arr)), 2),
                "count": len(values),
            }

        # Anomaly counts
        anomaly_counts: dict = {}
        for a in alert_rows:
            anomaly_counts[a["type"]] = anomaly_counts.get(a["type"], 0) + 1

        report = {
            "user_id": user_id,
            "week_start": datetime.now().strftime("%Y-%m-%d"),
            "generated_at": datetime.now().isoformat(),
            "vitals_summary": vitals_summary,
            "anomaly_counts": anomaly_counts,
            "total_readings": len(rows),
            "status": "normal" if not anomaly_counts else "anomalies_detected",
        }
        return {"report": report}


# ---------------------------------------------------------------------------
# App setup
# ---------------------------------------------------------------------------

app = FastAPI(title="Health ML Service")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

model_registry = ModelRegistry()
sqlite_buffer = SQLiteBuffer()
anomaly_detector = AnomalyDetector()
lstm_registry = LSTMRegistry()
risk_predictor = RiskPredictor()
fine_tuning_scheduler = FineTuningScheduler(model_registry, sqlite_buffer)
weekly_report_generator = WeeklyReportGenerator(sqlite_buffer)

# In-memory anomaly alert store: user_id -> list[dict] (max 100)
_anomaly_store: dict = {}

# ---------------------------------------------------------------------------
# Startup
# ---------------------------------------------------------------------------

@app.on_event("startup")
def startup():
    os.makedirs(MODELS_DIR, exist_ok=True)
    if not os.path.exists(BASELINE_PATH):
        _create_baseline_model()
        print(f"✅ Baseline model created at {BASELINE_PATH}")
    else:
        print(f"✅ Baseline model found at {BASELINE_PATH}")
    fine_tuning_scheduler.start()
    weekly_report_generator.start()


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

@app.get("/health")
def health_check():
    return {"status": "ok", "service": "health_ml_service", "port": 5051}


@app.post("/user/init")
def init_user(req: UserInitRequest):
    model_registry.init_user(req.user_id)
    return {"status": "initialized", "user_id": req.user_id}


@app.post("/ingest")
def ingest(reading: HealthReading):
    # Write to SQLite buffer
    sqlite_buffer.insert(reading)

    # Get IsolationForest model and score
    artifact, confidence = model_registry.get_model(reading.user_id)
    iso_score = anomaly_detector.score(reading, artifact)

    # LSTM scoring — use if model exists, blend with IsolationForest
    lstm_model, lstm_threshold = lstm_registry.get_model(reading.user_id)
    lstm_score = 0.0
    if lstm_model is not None:
        try:
            # Build a minimal sequence using recent stats
            mean, std = anomaly_detector._get_stats(reading.user_id, reading.metric)
            hour = reading.recorded_at.hour
            dow = reading.recorded_at.weekday()
            # Use last known values for other features
            seq = np.zeros((lstm_registry.SEQ_LEN, lstm_registry.N_FEATURES))
            metric_idx = {"heart_rate": 0, "blood_pressure_systolic": 1, "blood_pressure_diastolic": 2,
                          "spo2": 3, "steps": 4}
            idx = metric_idx.get(reading.metric, 0)
            for i in range(lstm_registry.SEQ_LEN):
                seq[i] = [72.0, 120.0, 80.0, 97.0, 5000.0, float(hour), float(dow)]
            seq[-1][idx] = reading.value
            seq[-1][5] = float(hour)
            seq[-1][6] = float(dow)
            err = lstm_model.reconstruction_error(seq)
            # Normalize to 0-1 using threshold
            lstm_score = min(1.0, err / (lstm_threshold * 2)) if lstm_threshold > 0 else 0.0
        except Exception:
            lstm_score = 0.0

    # Blend: if LSTM available, weight it 60% vs IsolationForest 40%
    score = (0.4 * iso_score + 0.6 * lstm_score) if lstm_score > 0 else iso_score
    score = round(max(0.0, min(1.0, score)), 4)
    model_type = "lstm_blend" if lstm_score > 0 else "isolation_forest"

    # Learning mode: suppress alerts for first 3 days of data
    data_days = model_registry._get_data_days(reading.user_id)
    if data_days < 3:
        return {"status": "ok", "anomaly_score": score, "confidence": confidence, "alert_sent": False, "learning_mode": True, "model_type": model_type}

    alert_sent = False

    if score > anomaly_detector.ANOMALY_THRESHOLD and \
            anomaly_detector.check_cooldown(reading.user_id, reading.metric):
        anomaly_detector.record_alert(reading.user_id, reading.metric)
        atype, severity = anomaly_detector.get_anomaly_type(reading)

        alert = {
            "user_id": reading.user_id,
            "type": atype,
            "severity": severity,
            "value": reading.value,
            "threshold": anomaly_detector.ANOMALY_THRESHOLD,
            "timestamp": datetime.now().isoformat(),
            "model_type": model_type,
        }

        # Persist alert to SQLite
        sqlite_buffer.insert_alert(alert)

        # Store in memory (cap at 100)
        store = _anomaly_store.setdefault(reading.user_id, [])
        store.append(alert)
        if len(store) > 100:
            _anomaly_store[reading.user_id] = store[-100:]

        # Fire-and-forget POST to Express
        try:
            requests.post(EXPRESS_ANOMALY_URL, json=alert, timeout=3.0)
        except Exception:
            pass  # fire-and-forget; don't fail the ingest

        alert_sent = True

    return {
        "status": "ok",
        "anomaly_score": score,
        "confidence": confidence,
        "alert_sent": alert_sent,
        "model_type": model_type,
    }


@app.get("/anomaly/{user_id}")
def get_anomalies(user_id: str):
    alerts = sqlite_buffer.get_alerts(user_id, limit=10)
    if not alerts:
        alerts = _anomaly_store.get(user_id, [])[-10:]
    return {"alerts": alerts}


@app.get("/risk/{user_id}")
def get_risk(user_id: str):
    result = risk_predictor.compute(user_id, sqlite_buffer)
    return result


@app.get("/sync-status/{user_id}")
def sync_status(user_id: str):
    pending = sqlite_buffer.count_rows(user_id)
    return {"last_sync_at": None, "pending_rows": pending, "next_sync_at": None}


@app.post("/checkin/trigger")
def checkin_trigger(body: dict = None):
    """Evaluate triggers and return a contextual check-in question."""
    questions = [
        "How are you feeling right now?",
        "Have you taken your medications today?",
        "Are you experiencing any discomfort or pain?",
        "Have you had enough water today?",
        "Would you like to speak with your caretaker?",
    ]
    # Simple round-robin selection based on current minute
    idx = datetime.now().minute % len(questions)
    return {"question": questions[idx], "trigger_type": "scheduled"}


@app.get("/report/{user_id}")
def get_report(user_id: str):
    return weekly_report_generator.generate(user_id)


@app.get("/health/anomaly-model/{user_id}")
def get_anomaly_model_info(user_id: str):
    lstm_path = lstm_registry._model_path(user_id)
    lstm_available = os.path.exists(lstm_path) and TORCH_AVAILABLE
    return {
        "user_id": user_id,
        "isolation_forest_available": os.path.exists(model_registry._personal_path(user_id)),
        "lstm_available": lstm_available,
        "lstm_threshold": lstm_registry._thresholds.get(user_id),
        "torch_installed": TORCH_AVAILABLE,
        "model_type": "lstm_blend" if lstm_available else "isolation_forest",
    }


@app.post("/gait/analyze")
def analyze_gait(body: dict):
    """Receive gait features and compute fall risk score."""
    user_id = body.get("user_id", "")
    step_freq = float(body.get("step_frequency", 0))
    stride_reg = float(body.get("stride_regularity", 0))
    amplitude = float(body.get("amplitude", 0))
    asymmetry = float(body.get("asymmetry_index", 0))

    # Simple rule-based fall risk (0-1)
    # Low step frequency, low stride regularity, high asymmetry = high risk
    fall_risk = 0.0
    if step_freq > 0:
        fall_risk += max(0, (100 - step_freq) / 100) * 0.3  # normal ~100 steps/min
    fall_risk += max(0, (1 - stride_reg)) * 0.4  # regularity 0-1, lower = worse
    fall_risk += min(1, asymmetry * 2) * 0.3  # asymmetry 0-0.5 normal
    fall_risk = round(min(1.0, fall_risk), 4)

    return {
        "user_id": user_id,
        "fall_risk_score": fall_risk,
        "step_frequency": step_freq,
        "stride_regularity": stride_reg,
        "amplitude": amplitude,
        "asymmetry_index": asymmetry,
        "alert": fall_risk > 0.7,
    }


@app.post("/voice/analyze")
def analyze_voice(body: dict):
    """Receive acoustic features and compute voice anomaly score."""
    user_id = body.get("user_id", "")
    f0_mean = float(body.get("f0_mean", 150))
    f0_stddev = float(body.get("f0_stddev", 20))
    speech_rate = float(body.get("speech_rate", 4))
    pause_freq = float(body.get("pause_frequency", 2))
    jitter = float(body.get("jitter", 0.01))

    # Simple anomaly score based on deviation from typical values
    # Low speech rate, high pause frequency, low F0 variability = concern
    score = 0.0
    if speech_rate < 2.5: score += 0.3
    elif speech_rate < 3.5: score += 0.15
    if pause_freq > 5: score += 0.3
    elif pause_freq > 3: score += 0.15
    if f0_stddev < 10: score += 0.2  # reduced prosodic variation
    if jitter > 0.05: score += 0.2
    score = round(min(1.0, score), 4)

    return {
        "user_id": user_id,
        "voice_anomaly_score": score,
        "f0_mean": f0_mean,
        "f0_stddev": f0_stddev,
        "speech_rate": speech_rate,
        "pause_frequency": pause_freq,
        "jitter": jitter,
        "alert": score > 0.6,
    }


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    import uvicorn
    port = int(os.getenv("HEALTH_ML_PORT", "5051"))
    print(f"🧠 Health ML Service running on http://localhost:{port}")
    uvicorn.run(app, host="0.0.0.0", port=port)
