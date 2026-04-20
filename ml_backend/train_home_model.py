"""
train_home_model.py — Train the room detection model on your home WiFi data.
Run after collect_home_fingerprints.py

Usage: python train_home_model.py
"""
import pandas as pd
import numpy as np
import joblib
import os
from sklearn.ensemble import GradientBoostingClassifier
from sklearn.preprocessing import LabelEncoder
from sklearn.model_selection import cross_val_score

INPUT_FILE = "home_fingerprints.csv"
OUTPUT_MODEL = "room_model.pkl"
OUTPUT_ENSEMBLE = "ensemble_model.pkl"

if not os.path.exists(INPUT_FILE):
    print(f"❌ {INPUT_FILE} not found. Run collect_home_fingerprints.py first.")
    exit(1)

print("🏠 Training home room detection model...")

df = pd.read_csv(INPUT_FILE)
label_col = "label"
feature_cols = [c for c in df.columns if c != label_col]

# Fill missing RSSI with -100 (not detected)
df[feature_cols] = df[feature_cols].fillna(-100)

X = df[feature_cols].values
y = df[label_col].values

le = LabelEncoder()
y_enc = le.fit_transform(y)

print(f"  Rooms: {list(le.classes_)}")
print(f"  Samples: {len(X)}")
print(f"  Features (WiFi networks): {len(feature_cols)}")

# Relative RSSI (same technique as original model)
X_rel = X - np.max(X, axis=1, keepdims=True)

# Train
model = GradientBoostingClassifier(n_estimators=100, max_depth=4, random_state=42)
model.fit(X_rel, y_enc)

# Cross-validate
scores = cross_val_score(model, X_rel, y_enc, cv=min(5, len(np.unique(y_enc))), scoring="accuracy")
print(f"  Accuracy: {scores.mean():.1%} ± {scores.std():.1%}")

# Save in same format as original ensemble_model.pkl
artifact = {
    "model": model,
    "features": feature_cols,
    "le": le,
    "rooms": list(le.classes_),
    "trained_at": pd.Timestamp.now().isoformat(),
}

joblib.dump(artifact, OUTPUT_MODEL)
joblib.dump(artifact, OUTPUT_ENSEMBLE)  # replaces the original model

print(f"\n✅ Model saved to {OUTPUT_MODEL} and {OUTPUT_ENSEMBLE}")
print(f"   Restart app.py to use the new model")
print(f"\nYour rooms: {', '.join(le.classes_)}")
