# Requirements Document

## Introduction

The Personalized Health ML Monitoring System is a major addition to the Guardian Companion elder care platform. It introduces per-user machine learning models that learn each resident's behavioral and physiological baseline over time, detect anomalies, and predict emerging health risks — all running silently in the background without requiring the user to open the app.

The system collects health data from Android (Google Fit API), iOS (Apple HealthKit), and Bluetooth/BLE smartwatches, stores recent data locally (IndexedDB in the browser, SQLite on the Python side), and syncs weekly summaries to the existing MySQL cloud database. It integrates with the existing WiFi fingerprint room-detection model (which remains architecturally separate) and adds GPS and IP geolocation for outdoor/away-from-home scenarios. Context-aware check-in questions are triggered by behavioral anomalies rather than fixed schedules. A caretaker dashboard gives family members and doctors real-time visibility into vitals, location, check-in responses, and ML-generated alerts.

---

## Glossary

- **Health_ML_Service**: The Python Flask/FastAPI microservice responsible for per-user model training, inference, anomaly detection, and risk prediction. Runs on a dedicated port (default 5051) separate from the existing location Flask service on port 5050.
- **Location_Service**: The existing Flask service (`ml_backend/app.py`) on port 5050 that performs WiFi fingerprint-based room detection using the XGBoost ensemble model. The Health_ML_Service MUST NOT modify or depend on the internal state of the Location_Service.
- **Data_Collector**: The browser-side TypeScript module and the Python-side SQLite agent responsible for ingesting health data from device APIs and storing it locally before cloud sync.
- **Sync_Agent**: The background process (Node.js worker or Python scheduler) that transfers locally buffered health data to the MySQL cloud database on a weekly cadence or when a threshold is exceeded.
- **Checkin_Engine**: The server-side component that evaluates behavioral triggers and emits check-in prompts to the frontend and/or push notification channel.
- **Caretaker_Dashboard**: The React page accessible to users with the `caretaker` or `doctor` role that displays real-time vitals, location, check-in history, anomaly alerts, and weekly reports.
- **Personal_Model**: A per-user scikit-learn/XGBoost model stored as a `.pkl` file (one per `user_id`) that is fine-tuned on that user's accumulated health data.
- **Baseline_Model**: A pre-trained model built on public health datasets (e.g., UCI Heart Disease, MIMIC-III aggregates) that serves as the starting point before sufficient personal data exists.
- **IndexedDB_Store**: The browser-side local database (accessed via the `idb` library) used to buffer health readings between device sync and cloud upload.
- **SQLite_Buffer**: The Python-side SQLite database file (`health_buffer_{user_id}.db`) used to store raw sensor readings received from the FastAPI `/sensor` endpoint before they are aggregated and synced.
- **Anomaly_Alert**: A structured JSON object `{ user_id, type, severity, value, threshold, timestamp }` emitted by the Health_ML_Service when a reading or pattern deviates from the user's personal baseline.
- **Risk_Prediction**: A forward-looking probability score (0–1) and associated label (e.g., "hypertension risk") produced by the Health_ML_Service based on trend analysis over the past 7–30 days.
- **BLE_Profile**: A Bluetooth Low Energy GATT service profile (e.g., Heart Rate Service 0x180D, Blood Pressure Service 0x1810) used to read data from smartwatches that expose standard health profiles.
- **Google_Fit_API**: Google's REST API (OAuth 2.0) for reading aggregated health data from Android devices and Wear OS watches.
- **HealthKit_API**: Apple's native framework for reading health and fitness data from iOS devices and Apple Watch, accessed via a React Native bridge or a dedicated iOS companion app endpoint.
- **IP_Geolocation_Service**: A third-party REST API (e.g., `ip-api.com`) that maps the device's public IP address to a city-level geographic location, used as a fallback when neither WiFi fingerprints nor GPS are available.
- **GPS_Module**: The browser Geolocation API (`navigator.geolocation`) or the device's native GPS, used to obtain precise outdoor coordinates.
- **Weekly_Report**: An auto-generated PDF or JSON summary of a user's health trends, anomaly count, check-in compliance, and risk scores, produced every 7 days when no emergency is active.
- **Push_Notification**: A Web Push API notification delivered to the user's registered browser/PWA service worker, used to surface check-in prompts when the app is not in the foreground.
- **Caretaker**: A user with the `caretaker` role (family member) who has read-only access to a linked elder's health data and receives alert notifications.
- **Doctor**: A user with the `doctor` role who has read-only access to a linked elder's health data, receives weekly reports, and can annotate records.
- **Elder**: A user with the `elder` role who is the subject of monitoring.
- **Trigger_Threshold**: A per-user, per-metric value (stored in MySQL) that, when exceeded, causes the Checkin_Engine to emit a check-in prompt. Thresholds are initialized from population norms and updated as the Personal_Model accumulates data.
- **Fine-Tuning_Cycle**: The scheduled process (daily, after midnight) during which the Health_ML_Service retrains the Personal_Model for each active user using the previous day's buffered data appended to the historical training set.

---

## Requirements

### Requirement 1: Per-User Personalized ML Model Lifecycle

**User Story:** As a system administrator, I want each elder to have their own ML model that starts from a generic health baseline and improves with their personal data over time, so that anomaly detection becomes increasingly accurate for that individual.

#### Acceptance Criteria

1. THE Health_ML_Service SHALL initialize a Personal_Model for a new user by copying the Baseline_Model weights and storing the result as `models/personal_{user_id}.pkl`.
2. WHEN a new user account is created with the `elder` role, THE Health_ML_Service SHALL create the Personal_Model for that user within 5 seconds of receiving the `user_created` event from the Express backend.
3. WHEN the Fine-Tuning_Cycle runs for a user, THE Health_ML_Service SHALL retrain the Personal_Model using all historical health readings for that user stored in MySQL, appended with the previous day's SQLite_Buffer data.
4. WHEN fewer than 7 days of personal data exist for a user, THE Health_ML_Service SHALL use the Baseline_Model for inference and SHALL label all predictions with `confidence: "baseline"`.
5. WHEN 7 or more days of personal data exist for a user, THE Health_ML_Service SHALL use the Personal_Model for inference and SHALL label predictions with `confidence: "personalized"`.
6. THE Health_ML_Service SHALL support at least 500 concurrent Personal_Models without exceeding 4 GB of combined memory by using lazy loading (load model on first request, evict after 10 minutes of inactivity).
7. WHEN the Fine-Tuning_Cycle completes successfully for a user, THE Health_ML_Service SHALL write a model version record `{ user_id, version, trained_at, sample_count, f1_score }` to the MySQL `model_versions` table.
8. IF the Fine-Tuning_Cycle produces a model with an F1 score more than 15% lower than the previous version, THEN THE Health_ML_Service SHALL retain the previous model version and log a `model_regression` warning.
9. THE Health_ML_Service SHALL remain architecturally independent from the Location_Service — it SHALL NOT import from, call, or share state with `ml_backend/app.py` or `ml_backend/ensemble_model.pkl`.

---

### Requirement 2: Health Data Collection — Android (Google Fit)

**User Story:** As an elder using an Android phone or Wear OS watch, I want my health data to be collected automatically from Google Fit, so that I do not need to manually enter readings.

#### Acceptance Criteria

1. THE Data_Collector SHALL authenticate with the Google Fit REST API using OAuth 2.0 Authorization Code flow, storing the refresh token encrypted in the MySQL `user_integrations` table.
2. WHEN the OAuth access token expires, THE Data_Collector SHALL refresh it using the stored refresh token without requiring the user to re-authenticate.
3. THE Data_Collector SHALL poll the Google Fit Aggregate API (`/fitness/v1/users/me/dataset:aggregate`) at most once every 15 minutes per user to retrieve heart rate, step count, sleep segments, SpO2, and activity type data.
4. WHEN new Google Fit data is retrieved, THE Data_Collector SHALL write each reading as a row in the IndexedDB_Store with fields `{ user_id, source: "google_fit", metric, value, unit, recorded_at, synced: false }`.
5. IF the Google Fit API returns an error code 429 (rate limit), THEN THE Data_Collector SHALL back off exponentially starting at 60 seconds and SHALL NOT retry more than 5 times before logging a `google_fit_rate_limit` warning.
6. IF the Google Fit API is unreachable for more than 30 minutes, THEN THE Data_Collector SHALL surface a non-blocking status indicator in the Health Vitals UI showing "Google Fit: Disconnected".
7. WHERE blood pressure data is available from a connected Google Fit-compatible device, THE Data_Collector SHALL collect systolic and diastolic readings and store them with `metric: "blood_pressure"`.

---

### Requirement 3: Health Data Collection — iOS (Apple HealthKit)

**User Story:** As an elder using an iPhone or Apple Watch, I want my health data to be collected from Apple HealthKit, so that I do not need to manually enter readings.

#### Acceptance Criteria

1. THE Data_Collector SHALL request HealthKit read permissions for HKQuantityTypeIdentifierHeartRate, HKQuantityTypeIdentifierBloodPressureSystolic, HKQuantityTypeIdentifierBloodPressureDiastolic, HKQuantityTypeIdentifierOxygenSaturation, HKQuantityTypeIdentifierStepCount, HKCategoryTypeIdentifierSleepAnalysis, and HKQuantityTypeIdentifierActiveEnergyBurned via a React Native bridge or a dedicated iOS companion endpoint.
2. WHEN HealthKit permission is granted, THE Data_Collector SHALL register an HKObserverQuery for each permitted data type so that new readings trigger a background delivery callback within 60 seconds of the reading being recorded on the device.
3. WHEN a HealthKit background delivery callback fires, THE Data_Collector SHALL write the new reading to the IndexedDB_Store with `{ user_id, source: "healthkit", metric, value, unit, recorded_at, synced: false }`.
4. IF the user denies HealthKit permission for a specific data type, THEN THE Data_Collector SHALL continue collecting all other permitted data types and SHALL display a per-metric permission status in the app settings page.
5. THE Data_Collector SHALL NOT store raw HealthKit data outside of the device's local storage (IndexedDB_Store or SQLite_Buffer) until the user has explicitly consented to cloud sync in the app settings.

---

### Requirement 4: Health Data Collection — Smartwatches via BLE

**User Story:** As an elder wearing a Bluetooth smartwatch that exposes standard BLE health profiles, I want my watch data to be collected automatically, so that continuous heart rate and activity data is available without phone interaction.

#### Acceptance Criteria

1. THE Data_Collector SHALL scan for BLE peripherals advertising the Heart Rate Service (UUID 0x180D) and Blood Pressure Service (UUID 0x1810) using the Web Bluetooth API or a Python BLE library (e.g., `bleak`).
2. WHEN a BLE peripheral with a supported health profile is discovered and paired, THE Data_Collector SHALL subscribe to the Heart Rate Measurement characteristic (UUID 0x2A37) and receive notifications at the device's native cadence (typically every 1–5 seconds).
3. WHEN a heart rate notification is received from a BLE device, THE Data_Collector SHALL downsample to one reading per 60 seconds by storing the median value of all readings in that minute, writing the result to the SQLite_Buffer.
4. WHEN a BLE connection is lost, THE Data_Collector SHALL attempt to reconnect every 30 seconds for up to 10 minutes before marking the device as `disconnected` and surfacing a status indicator in the UI.
5. IF a BLE device does not expose standard GATT profiles (e.g., proprietary Samsung or Fitbit protocol), THEN THE Data_Collector SHALL fall back to the platform API (Google Fit or HealthKit) for that device's data and SHALL log a `ble_fallback` event.
6. THE Data_Collector SHALL support simultaneous connections to at most 3 BLE health peripherals per user session.

---

### Requirement 5: Local Data Storage and Cloud Sync Strategy

**User Story:** As a system designer, I want small/frequent health readings stored locally first and synced to the cloud on a weekly cadence, so that the system works offline and does not overload the MySQL database with high-frequency writes.

#### Acceptance Criteria

1. THE Data_Collector SHALL write all incoming health readings (from Google Fit, HealthKit, and BLE) to the IndexedDB_Store immediately upon receipt, before any network operation.
2. THE Sync_Agent SHALL run every 7 days (configurable via the `sync_interval_days` setting in MySQL `user_settings`) and transfer all IndexedDB_Store rows where `synced: false` to the MySQL `health_readings` table.
3. WHEN the Sync_Agent transfers a batch of readings, THE Sync_Agent SHALL mark each transferred row as `synced: true` in the IndexedDB_Store and SHALL NOT delete local rows for 30 days after sync.
4. WHEN the IndexedDB_Store exceeds 50,000 rows for a single user, THE Sync_Agent SHALL trigger an immediate out-of-cycle sync regardless of the weekly schedule.
5. THE Sync_Agent SHALL aggregate raw BLE readings (one per minute) into hourly summaries (min, max, mean, stddev) before writing to MySQL, to limit row volume.
6. IF the Sync_Agent encounters a MySQL connection error during a sync attempt, THEN THE Sync_Agent SHALL retry with exponential backoff (initial delay 5 minutes, max 3 retries) and SHALL preserve all local data until a successful sync is confirmed.
7. THE SQLite_Buffer on the Python side SHALL store raw sensor readings from the FastAPI `/sensor` endpoint and SHALL be flushed to MySQL daily at 02:00 local time by the Fine-Tuning_Cycle process.
8. THE Health_ML_Service SHALL expose a `GET /health/sync-status/{user_id}` endpoint that returns `{ last_sync_at, pending_rows, next_sync_at }` so the frontend can display sync status.

---

### Requirement 6: Three-Layer Location System

**User Story:** As a caretaker, I want to know whether the elder is in a specific room at home, somewhere outdoors nearby, or far away, so that I can assess their safety at a glance.

**How the three layers work:**

The system uses a priority cascade. Layer 1 (WiFi fingerprint) is the most precise and is always attempted first when the device is connected to the home WiFi network — it identifies the specific room using the existing XGBoost ensemble model. If the device is not on the home network (no matching SSID), Layer 2 (GPS) is used to obtain outdoor coordinates via the browser Geolocation API. If GPS is unavailable or denied, Layer 3 (IP geolocation) provides a city-level fallback using the device's public IP address. The Location_Service continues to own Layer 1 exclusively; the new Location_Aggregator component in the Express backend owns Layers 2 and 3 and merges all three into a unified location context.

#### Acceptance Criteria

1. THE Location_Aggregator SHALL query the Location_Service `GET /status` endpoint every 2 seconds to obtain the current WiFi fingerprint result when the device is on the home network.
2. WHEN the Location_Service returns `location_model_ready: false` or the device is not on the home WiFi network, THE Location_Aggregator SHALL request GPS coordinates from the browser Geolocation API with `enableHighAccuracy: true` and a timeout of 10 seconds.
3. WHEN GPS coordinates are obtained, THE Location_Aggregator SHALL classify the location as `outdoor_nearby` if the coordinates are within 500 meters of the registered home address, or `outdoor_away` if beyond 500 meters.
4. IF GPS is unavailable or the user denies location permission, THEN THE Location_Aggregator SHALL call the IP_Geolocation_Service API and return a city-level location string with `source: "ip_geolocation"` and `accuracy: "city"`.
5. THE Location_Aggregator SHALL return a unified location object `{ layer, source, room, coordinates, accuracy, timestamp }` where `layer` is one of `"wifi_fingerprint"`, `"gps"`, or `"ip_geolocation"`.
6. THE Location_Aggregator SHALL write each location update to the MySQL `location_history` table with a maximum write frequency of once per 30 seconds to avoid excessive database writes.
7. WHEN the elder's location changes from an indoor room to `outdoor_away`, THE Location_Aggregator SHALL emit a `location_change` event to the Checkin_Engine within 10 seconds of the transition being confirmed.
8. THE Location_Service (WiFi fingerprint, port 5050) SHALL remain the sole owner of Layer 1 logic — the Location_Aggregator SHALL NOT replicate or modify the fingerprint model.

---

### Requirement 7: Anomaly Detection

**User Story:** As a caretaker, I want the system to automatically detect when the elder's vitals or behavior deviate from their personal baseline, so that I am alerted before a situation becomes an emergency.

#### Acceptance Criteria

1. WHEN a new health reading is ingested, THE Health_ML_Service SHALL run the Personal_Model (or Baseline_Model if insufficient data) inference within 3 seconds and produce an anomaly score between 0 and 1.
2. WHEN the anomaly score for a reading exceeds the user's Trigger_Threshold for that metric, THE Health_ML_Service SHALL emit an Anomaly_Alert to the Express backend via a `POST /internal/anomaly-alert` webhook.
3. THE Health_ML_Service SHALL detect the following anomaly types: `heart_rate_spike` (instantaneous HR > personal mean + 3 SD), `heart_rate_drop` (instantaneous HR < personal mean - 3 SD), `bp_elevated` (systolic > 140 or diastolic > 90 sustained over 2 consecutive readings), `inactivity_prolonged` (no movement detected for a duration exceeding 2× the user's personal median inactivity period for that time of day), and `location_anomaly` (time spent in a room exceeds 2× the user's personal median duration for that room at that time of day).
4. WHEN an Anomaly_Alert of type `heart_rate_spike`, `heart_rate_drop`, or `bp_elevated` is received by the Express backend, THE Express backend SHALL forward the alert to all registered Caretakers and Doctors for that elder via Telegram notification within 15 seconds.
5. WHEN an Anomaly_Alert of type `inactivity_prolonged` or `location_anomaly` is received, THE Checkin_Engine SHALL emit a check-in prompt to the elder before escalating to caretaker notification (see Requirement 9).
6. THE Health_ML_Service SHALL NOT generate duplicate Anomaly_Alerts for the same metric within a 10-minute cooldown window per user per metric type.
7. IF the Health_ML_Service is unavailable, THEN THE Express backend SHALL apply static fallback thresholds (HR > 120 bpm, systolic > 160 mmHg) to incoming readings and emit alerts based on those thresholds.

---

### Requirement 8: Health Risk Prediction

**User Story:** As a doctor, I want to see trend-based risk predictions for my patients, so that I can intervene proactively before a health event occurs.

#### Acceptance Criteria

1. THE Health_ML_Service SHALL compute a Risk_Prediction for each elder once every 24 hours using the previous 30 days of health readings stored in MySQL.
2. THE Health_ML_Service SHALL produce Risk_Predictions for the following risk categories: `hypertension_risk`, `cardiac_arrhythmia_risk`, `hypoglycemia_risk`, `fall_risk` (based on inactivity and location patterns), and `sleep_disorder_risk`.
3. WHEN a Risk_Prediction score for any category exceeds 0.75, THE Health_ML_Service SHALL emit a `high_risk` Anomaly_Alert to the Express backend, which SHALL notify the linked Doctor via email within 1 hour.
4. THE Health_ML_Service SHALL include a `contributing_factors` array in each Risk_Prediction response, listing the top 3 features (e.g., "systolic BP trend +8 mmHg over 14 days") that contributed to the score.
5. WHEN fewer than 7 days of personal data exist, THE Health_ML_Service SHALL return `{ risk_predictions: null, reason: "insufficient_data" }` and SHALL NOT emit risk-based alerts.
6. THE Health_ML_Service SHALL expose a `GET /health/risk/{user_id}` endpoint that returns the latest Risk_Prediction object for display in the Caretaker_Dashboard.

---

### Requirement 9: Context-Aware Check-in Questions

**User Story:** As an elder, I want the system to ask me how I am feeling only when something unusual is detected — not on a fixed schedule — so that check-ins feel relevant and not intrusive.

#### Acceptance Criteria

1. THE Checkin_Engine SHALL evaluate behavioral triggers continuously and SHALL emit a check-in prompt only when at least one of the following conditions is met: (a) the elder has been in a single room for longer than 2× their personal median duration for that room at that time of day; (b) a `heart_rate_spike` or `heart_rate_drop` Anomaly_Alert has been received; (c) no movement has been detected for a duration exceeding the `inactivity_prolonged` threshold; (d) the current time is between 20:00 and 22:00 local time and no end-of-day check-in has been completed for that calendar day.
2. WHEN a check-in prompt is triggered, THE Checkin_Engine SHALL select the most contextually relevant question from the following set: "Are you okay?", "How are you feeling right now?", "You've been in [room] for a while — is everything alright?", "Your heart rate seems elevated — are you feeling okay?", "It looks like you haven't moved in a while — are you comfortable?", "How was your day today?" (end-of-day only).
3. WHEN a check-in prompt is triggered, THE Checkin_Engine SHALL display the question as an overlay in the web app AND SHALL send a Push_Notification to the elder's registered service worker within 5 seconds.
4. WHEN the elder responds to a check-in prompt, THE Checkin_Engine SHALL store the response in the MySQL `checkin_responses` table with fields `{ user_id, prompt, response, responded_at, trigger_type }`.
5. WHEN the elder does not respond to a check-in prompt within 5 minutes, THE Checkin_Engine SHALL escalate by notifying all registered Caretakers for that elder via Telegram with the message "No response to check-in: [prompt text]. Please check on [elder name]."
6. THE Checkin_Engine SHALL NOT emit more than 3 check-in prompts within any 1-hour window for a single user, to prevent alert fatigue.
7. WHEN the elder responds "I'm okay" or equivalent affirmative, THE Checkin_Engine SHALL log the response and SHALL NOT escalate to caretaker notification for that trigger event.
8. THE Checkin_Engine SHALL integrate with the existing CompanionChat component — check-in prompts SHALL appear as AI messages in the chat interface in addition to the overlay notification.

---

### Requirement 10: Caretaker Dashboard

**User Story:** As a family member or doctor, I want a dedicated dashboard that shows me the elder's current status, recent vitals, location, check-in history, and any active alerts, so that I can monitor their wellbeing without calling them.

#### Acceptance Criteria

1. THE Caretaker_Dashboard SHALL be accessible only to users with the `caretaker` or `doctor` role and SHALL redirect users with the `elder` role to the standard dashboard.
2. THE Caretaker_Dashboard SHALL display the following real-time panels, each refreshing at most every 10 seconds: (a) Current Location (unified location object from the Location_Aggregator); (b) Latest Vitals (most recent heart rate, BP, SpO2, steps from MySQL); (c) Active Anomaly Alerts (list of unacknowledged Anomaly_Alerts); (d) Recent Check-in Responses (last 5 responses with timestamps); (e) Risk Prediction Summary (current scores for all 5 risk categories).
3. WHEN an Anomaly_Alert of severity `high` is received, THE Caretaker_Dashboard SHALL display a full-screen alert banner with the alert details and SHALL play an audible notification sound.
4. THE Caretaker_Dashboard SHALL allow a Caretaker or Doctor to acknowledge an Anomaly_Alert by clicking "Acknowledge", which SHALL mark the alert as `acknowledged_at` in MySQL and remove it from the active alerts panel.
5. THE Caretaker_Dashboard SHALL display a "Weekly Report" section that shows the auto-generated Weekly_Report for the most recent completed week, with a download link for the PDF version.
6. WHEN the elder triggers the existing SOS button, THE Caretaker_Dashboard SHALL display the SOS event as a critical Anomaly_Alert with severity `critical` and SHALL integrate with the existing Nodemailer SOS email flow.
7. THE Caretaker_Dashboard SHALL support monitoring multiple elders simultaneously — a Caretaker with links to more than one elder SHALL see a tabbed or card-based layout with one panel per elder.
8. WHERE the Doctor role is active, THE Caretaker_Dashboard SHALL display an additional "Clinical Notes" panel allowing the Doctor to annotate any health reading or alert with free text, stored in MySQL `clinical_notes`.

---

### Requirement 11: Weekly Report Generation

**User Story:** As a doctor or family member, I want a weekly health summary report generated automatically when the elder is doing well, so that I stay informed without being overwhelmed by daily notifications.

#### Acceptance Criteria

1. THE Health_ML_Service SHALL generate a Weekly_Report for each elder every 7 days at 08:00 local time, provided no `critical` Anomaly_Alert is active for that user.
2. THE Weekly_Report SHALL include: (a) average, min, and max values for each tracked vital metric over the past 7 days; (b) anomaly count by type; (c) check-in compliance rate (responses / prompts × 100%); (d) Risk_Prediction scores with trend direction (improving / stable / worsening) compared to the previous week; (e) location pattern summary (most frequent rooms and durations).
3. WHEN a Weekly_Report is generated, THE Health_ML_Service SHALL store it as a JSON record in MySQL `weekly_reports` and SHALL trigger an email to all linked Doctors and Caretakers via the existing Nodemailer integration.
4. IF a `critical` Anomaly_Alert is active at the scheduled report time, THEN THE Health_ML_Service SHALL defer the Weekly_Report generation by 24 hours and SHALL retry until the alert is resolved or 7 days have elapsed.
5. THE Caretaker_Dashboard SHALL render the Weekly_Report as a formatted summary card and SHALL provide a "Download PDF" button that generates a client-side PDF using a library such as `jsPDF`.

---

### Requirement 12: Background Operation and PWA Service Worker

**User Story:** As an elder, I want the monitoring system to run silently in the background without requiring me to keep the app open, so that I am protected even when I am not actively using my phone or computer.

#### Acceptance Criteria

1. THE Data_Collector SHALL register a PWA service worker that maintains a background sync queue, ensuring health data collection and check-in delivery continue when the app tab is closed or the device screen is off.
2. WHEN the service worker receives a Push_Notification for a check-in prompt, THE service worker SHALL display the notification using the Web Push API even if the app is not in the foreground.
3. THE service worker SHALL use the Background Sync API to retry failed IndexedDB-to-MySQL sync operations when the device regains network connectivity.
4. WHEN the app is installed as a PWA (added to home screen), THE Data_Collector SHALL request persistent storage permission (`navigator.storage.persist()`) to prevent the browser from evicting the IndexedDB_Store.
5. THE Health_ML_Service SHALL run as a persistent background process managed by a process manager (e.g., `supervisord` or `pm2`) and SHALL automatically restart within 30 seconds of an unexpected crash.
6. THE Checkin_Engine SHALL operate as a Node.js worker thread within the Express backend process, polling for trigger conditions every 60 seconds without blocking the main HTTP event loop.

---

### Requirement 13: Data Privacy and Consent

**User Story:** As an elder, I want full control over what health data is collected and shared, so that I can trust the system with sensitive personal information.

#### Acceptance Criteria

1. THE Data_Collector SHALL present a granular consent screen during onboarding that lists each data type (heart rate, BP, SpO2, steps, sleep, location) and each data source (Google Fit, HealthKit, BLE, GPS, IP geolocation) with individual opt-in toggles.
2. WHEN the elder revokes consent for a specific data type or source, THE Data_Collector SHALL stop collecting that data within 60 seconds and SHALL delete all locally stored rows of that type from the IndexedDB_Store.
3. THE Sync_Agent SHALL NOT transfer any data type to MySQL for which the elder has not granted cloud sync consent.
4. THE Health_ML_Service SHALL encrypt all Personal_Model files at rest using AES-256, with the encryption key stored in an environment variable separate from the model storage directory.
5. THE Express backend SHALL enforce role-based access control so that a Caretaker can only access health data for elders explicitly linked to their account in the MySQL `caretaker_links` table.
6. THE Express backend SHALL log all access to health data (reads and writes) in a MySQL `audit_log` table with fields `{ accessor_user_id, target_user_id, action, resource, timestamp }`.

---

### Requirement 14: Health Data Serialization and Round-Trip Integrity

**User Story:** As a developer, I want health readings to be serialized and deserialized consistently across the browser, Express backend, and Python ML service, so that no data is lost or corrupted during transit or storage.

#### Acceptance Criteria

1. THE Data_Collector SHALL serialize all health readings to JSON before writing to the IndexedDB_Store, using the canonical schema `{ user_id: string, source: string, metric: string, value: number, unit: string, recorded_at: ISO8601_string, synced: boolean }`.
2. THE Sync_Agent SHALL deserialize IndexedDB_Store JSON rows and re-serialize them as MySQL INSERT payloads without loss of precision for floating-point values (use `DECIMAL(10,4)` columns).
3. FOR ALL valid health reading objects, serializing to JSON then deserializing SHALL produce an object equal to the original (round-trip property) — no field truncation, type coercion, or timezone shift SHALL occur.
4. THE Health_ML_Service SHALL accept health readings from the Express backend as JSON over HTTP and SHALL parse them into Python dataclasses using `pydantic`, returning a descriptive validation error for any malformed input.
5. WHEN the Health_ML_Service receives a malformed health reading (missing required field, out-of-range value, or invalid ISO8601 timestamp), THE Health_ML_Service SHALL return HTTP 422 with a structured error body `{ field, error, received_value }` and SHALL NOT store the malformed record.
6. FOR ALL valid pydantic health reading models, serializing to JSON (`.model_dump_json()`) then parsing back (`HealthReading.model_validate_json()`) SHALL produce an equivalent model instance (round-trip property).

---

### Requirement 15: LSTM-Based Time-Series Anomaly Detection

**User Story:** As a system designer, I want the anomaly detection model to use an LSTM neural network instead of IsolationForest, so that temporal patterns and sequential dependencies in vital signs are captured more accurately.

#### Acceptance Criteria

1. THE Health_ML_Service SHALL replace the IsolationForest anomaly scorer with an LSTM-based sequence model that accepts a sliding window of the last 24 hourly readings per metric as input.
2. WHEN training the LSTM model for a user, THE Health_ML_Service SHALL use a sequence length of 24 time steps and a prediction horizon of 1 step, trained to reconstruct the input sequence so that reconstruction error serves as the anomaly score.
3. WHEN the LSTM reconstruction error for a reading exceeds the user's per-metric Trigger_Threshold, THE Health_ML_Service SHALL emit an Anomaly_Alert with `model_type: "lstm"` in the alert payload.
4. WHEN fewer than 7 days of personal data exist for a user, THE Health_ML_Service SHALL fall back to a pre-trained LSTM Baseline_Model and SHALL label predictions with `confidence: "baseline"`.
5. THE Health_ML_Service SHALL store the LSTM model weights as a `.h5` or `.pt` file under `models/lstm_{user_id}.h5` (or `.pt`), separate from the XGBoost Personal_Model used for risk prediction.
6. WHEN the Fine-Tuning_Cycle runs, THE Health_ML_Service SHALL retrain the LSTM model using the same historical data pipeline as the XGBoost model and SHALL apply the same regression guard (roll back if reconstruction loss increases by more than 15% compared to the previous version).
7. THE Health_ML_Service SHALL compute anomaly scores using the LSTM model within 3 seconds of receiving a new reading, maintaining the same latency guarantee as Requirement 7.1.
8. THE Health_ML_Service SHALL expose a `GET /health/anomaly-model/{user_id}` endpoint returning `{ model_type: "lstm", version, trained_at, window_size, threshold }` for diagnostic purposes.

---

### Requirement 16: NEWS2 Early Warning Score

**User Story:** As a doctor, I want the system to compute a NEWS2 Early Warning Score from the elder's vitals, so that I receive a standardized clinical deterioration signal that integrates with existing hospital triage protocols.

#### Acceptance Criteria

1. THE Health_ML_Service SHALL compute a NEWS2 score (range 0–20) for each elder whenever a complete set of required vitals is available: respiratory rate, oxygen saturation (SpO2), systolic blood pressure, heart rate, level of consciousness (AVPU), and temperature.
2. WHEN computing the NEWS2 score, THE Health_ML_Service SHALL apply the standard NHS NEWS2 scoring table: respiratory rate (0–3 points), SpO2 scale 1 (0–3 points), systolic BP (0–3 points), heart rate (0–3 points), consciousness (0–3 points), and temperature (0–2 points), summing all sub-scores.
3. WHEN the NEWS2 score is 5 or above, THE Health_ML_Service SHALL emit an Anomaly_Alert with `type: "news2_medium_risk"` and `severity: "medium"` to the Express backend.
4. WHEN the NEWS2 score is 7 or above, THE Health_ML_Service SHALL emit an Anomaly_Alert with `type: "news2_high_risk"` and `severity: "high"` to the Express backend, which SHALL notify the linked Doctor within 15 minutes.
5. WHEN one or more required vitals are missing, THE Health_ML_Service SHALL compute a partial NEWS2 score using only available sub-scores and SHALL include a `missing_vitals` array in the response indicating which parameters were absent.
6. THE Health_ML_Service SHALL expose a `GET /health/news2/{user_id}` endpoint returning `{ score, sub_scores, missing_vitals, computed_at, alert_level }` for display in the Caretaker_Dashboard.
7. THE Health_ML_Service SHALL store each NEWS2 computation in the MySQL `news2_scores` table with fields `{ user_id, score, sub_scores_json, missing_vitals_json, computed_at }`.
8. FOR ALL valid combinations of NEWS2 sub-scores, the total score SHALL equal the arithmetic sum of all individual sub-scores and SHALL remain within the range 0–20.

---

### Requirement 17: Medication Tracking and Reminders

**User Story:** As an elder, I want the system to track my medication schedule and remind me when doses are due, so that I do not miss medications or accidentally double-dose.

#### Acceptance Criteria

1. THE Express backend SHALL expose a `POST /api/medications` endpoint that accepts a medication schedule entry `{ user_id, medication_name, dose_mg, frequency, times_of_day[], start_date, end_date }` and stores it in a MySQL `medications` table.
2. THE Checkin_Engine SHALL evaluate medication schedules every 5 minutes and SHALL emit a medication reminder Push_Notification to the elder when a scheduled dose time is within 15 minutes and no confirmation has been received for that dose.
3. WHEN the elder confirms a dose via the app, THE Express backend SHALL record the confirmation in a MySQL `medication_logs` table with fields `{ user_id, medication_id, scheduled_at, confirmed_at, status: "taken" }`.
4. WHEN a scheduled dose time passes without confirmation within 60 minutes, THE Checkin_Engine SHALL record the dose as `status: "missed"` in `medication_logs` and SHALL notify all registered Caretakers via Telegram with the message "Missed dose: [medication_name] at [scheduled_time] for [elder_name]."
5. THE Express backend SHALL expose a `GET /api/medications/interactions` endpoint that accepts a list of medication names and queries a drug interaction database (e.g., OpenFDA API) to return known interactions with `severity: "minor" | "moderate" | "major"`.
6. WHEN a new medication is added to a user's schedule and a `major` drug interaction is detected with an existing medication, THE Express backend SHALL emit an Anomaly_Alert with `type: "drug_interaction_major"` and `severity: "high"` and SHALL notify the linked Doctor within 15 minutes.
7. THE Caretaker_Dashboard SHALL display a "Medications" panel showing the current schedule, today's taken/missed doses, and any active drug interaction warnings.
8. THE Checkin_Engine SHALL NOT emit more than 3 medication reminder notifications per medication per day to prevent alert fatigue.

---

### Requirement 18: Gait Analysis via Phone Accelerometer

**User Story:** As a caretaker, I want the system to analyze the elder's walking patterns using the phone's accelerometer, so that I receive early warnings of fall risk or cognitive decline indicated by gait changes.

#### Acceptance Criteria

1. THE Data_Collector SHALL access the device accelerometer via the `DeviceMotion` API (browser) or the native accelerometer sensor (React Native) and SHALL sample at 50 Hz during detected walking episodes.
2. WHEN a walking episode is detected (sustained non-zero acceleration variance for at least 5 consecutive seconds), THE Data_Collector SHALL capture a 10-second accelerometer window and POST it to the Health_ML_Service `POST /gait/analyze` endpoint.
3. THE Health_ML_Service SHALL extract gait features from the accelerometer window: step frequency (steps/min), stride regularity (autocorrelation coefficient), vertical acceleration amplitude, and gait asymmetry index.
4. THE Health_ML_Service SHALL compute a fall risk score (0–1) from the extracted gait features using a pre-trained gait classification model and SHALL update the `fall_risk` component of the user's Risk_Prediction.
5. WHEN the fall risk score exceeds 0.7, THE Health_ML_Service SHALL emit an Anomaly_Alert with `type: "gait_fall_risk"` and `severity: "medium"` to the Express backend.
6. THE Health_ML_Service SHALL track gait feature trends over 30 days and SHALL flag a `cognitive_decline_gait` signal when stride regularity decreases by more than 15% compared to the user's 30-day baseline.
7. WHEN a `cognitive_decline_gait` signal is detected, THE Health_ML_Service SHALL emit an Anomaly_Alert with `type: "cognitive_decline_gait"` and `severity: "medium"` and SHALL include the trend data in the `contributing_factors` array.
8. THE Health_ML_Service SHALL store each gait analysis result in a MySQL `gait_analyses` table with fields `{ user_id, step_frequency, stride_regularity, amplitude, asymmetry_index, fall_risk_score, analyzed_at }`.
9. THE Data_Collector SHALL NOT transmit raw accelerometer samples to the cloud — only the extracted gait features and risk scores SHALL be stored in MySQL.

---

### Requirement 19: Cognitive Decline Detection from Check-in Responses

**User Story:** As a doctor, I want the system to analyze trends in the elder's check-in response patterns over time, so that early indicators of cognitive decline can be detected before clinical symptoms become obvious.

#### Acceptance Criteria

1. THE Health_ML_Service SHALL analyze each check-in response stored in `checkin_responses` and SHALL compute the following response metrics: response latency (seconds from prompt delivery to first keystroke), word count, sentiment score (−1 to +1), and lexical diversity (unique words / total words).
2. THE Health_ML_Service SHALL maintain a 30-day rolling baseline of response metrics per user and SHALL flag a `cognitive_decline_response` signal when any two of the following conditions are simultaneously true over a 7-day window: (a) average response latency increases by more than 50% compared to the 30-day baseline; (b) average word count decreases by more than 30% compared to the 30-day baseline; (c) lexical diversity decreases by more than 20% compared to the 30-day baseline; (d) sentiment trend is negative for 5 or more consecutive responses.
3. WHEN a `cognitive_decline_response` signal is detected, THE Health_ML_Service SHALL emit an Anomaly_Alert with `type: "cognitive_decline_response"` and `severity: "medium"` and SHALL include the specific triggering conditions in the `contributing_factors` array.
4. THE Health_ML_Service SHALL store computed response metrics in a MySQL `checkin_metrics` table with fields `{ user_id, checkin_id, response_latency_ms, word_count, sentiment_score, lexical_diversity, computed_at }`.
5. THE Caretaker_Dashboard SHALL display a "Cognitive Trend" panel showing 30-day sparklines for response latency, word count, and sentiment score.
6. WHEN fewer than 10 check-in responses exist for a user, THE Health_ML_Service SHALL return `{ cognitive_signal: null, reason: "insufficient_data" }` and SHALL NOT emit cognitive decline alerts.
7. THE Health_ML_Service SHALL expose a `GET /health/cognitive/{user_id}` endpoint returning the latest cognitive metrics and trend direction for display in the Caretaker_Dashboard.

---

### Requirement 20: Social Isolation Score

**User Story:** As a caretaker, I want a weekly social isolation score for the elder, so that I can identify periods of withdrawal that may indicate depression or deteriorating mental health.

#### Acceptance Criteria

1. THE Health_ML_Service SHALL compute a Social_Isolation_Score (0–100, where 100 is most isolated) for each elder once per week as part of the Weekly_Report generation cycle.
2. THE Health_ML_Service SHALL derive the Social_Isolation_Score from the following weighted inputs: check-in compliance rate (weight 0.35, lower compliance → higher isolation), room movement diversity (weight 0.30, fewer distinct rooms visited → higher isolation), and communication frequency (weight 0.35, fewer outbound messages or calls logged → higher isolation).
3. WHEN the Social_Isolation_Score exceeds 70, THE Health_ML_Service SHALL emit an Anomaly_Alert with `type: "social_isolation_high"` and `severity: "medium"` and SHALL include the score and contributing factors in the alert payload.
4. THE Health_ML_Service SHALL include the Social_Isolation_Score and its week-over-week trend (improving / stable / worsening) in the Weekly_Report.
5. THE Health_ML_Service SHALL store each weekly Social_Isolation_Score in the MySQL `isolation_scores` table with fields `{ user_id, score, checkin_compliance, room_diversity, communication_frequency, computed_at }`.
6. THE Caretaker_Dashboard SHALL display the current Social_Isolation_Score as a gauge widget with color coding: green (0–40), amber (41–70), red (71–100).
7. WHEN fewer than 7 days of location and check-in data exist for a user, THE Health_ML_Service SHALL return `{ isolation_score: null, reason: "insufficient_data" }` and SHALL NOT emit isolation alerts.
8. FOR ALL valid weekly input vectors, the Social_Isolation_Score SHALL remain within the range 0–100 and SHALL be a deterministic function of the three weighted inputs.

---

### Requirement 21: LLM-Generated Contextual Alert Explanations

**User Story:** As a caretaker or doctor, I want alert notifications to include a plain-language explanation of what triggered the alert and what action to consider, so that I can respond appropriately without needing to interpret raw metric values.

#### Acceptance Criteria

1. WHEN an Anomaly_Alert is emitted by the Health_ML_Service, THE Express backend SHALL call the existing Groq API integration to generate a contextual explanation for the alert using the `llama3-8b-8192` model (or the model already configured in the project).
2. THE Express backend SHALL construct the Groq prompt using the alert fields `{ type, severity, value, threshold, user_name, timestamp }` and the elder's most recent 3 vitals readings as context, requesting a plain-language explanation of at most 3 sentences.
3. WHEN the Groq API returns a response, THE Express backend SHALL append the generated explanation as an `explanation` field to the Anomaly_Alert record in MySQL `anomaly_alerts` before forwarding the alert to Caretakers.
4. WHEN the Groq API is unavailable or returns an error, THE Express backend SHALL use a static template explanation based on the alert type (e.g., "Heart rate spike detected — value exceeded personal threshold. Please check on [elder_name].") and SHALL log a `groq_api_error` event.
5. THE Caretaker_Dashboard SHALL display the `explanation` field alongside each alert in the Active Anomaly Alerts panel, rendered as readable prose rather than raw JSON.
6. THE Express backend SHALL cache Groq-generated explanations for identical `(alert_type, severity)` combinations for up to 1 hour to reduce API call volume during alert storms.
7. WHEN generating the Groq prompt, THE Express backend SHALL NOT include any personally identifiable information beyond the elder's first name and SHALL NOT include raw medical record identifiers.

---

### Requirement 22: Voice Analysis During Check-ins

**User Story:** As a doctor, I want the system to analyze the elder's voice during audio check-ins for speech pattern changes that may indicate early dementia or neurological decline, so that clinical intervention can be initiated earlier.

#### Acceptance Criteria

1. WHERE the elder has granted microphone permission and opted into voice analysis in the consent screen, THE Checkin_Engine SHALL record a 15–30 second audio sample during each check-in interaction using the browser `MediaRecorder` API.
2. WHEN an audio sample is recorded, THE Data_Collector SHALL extract the following acoustic features client-side before transmission: mean fundamental frequency (F0), F0 standard deviation, speech rate (syllables/second estimated from energy envelope), pause frequency (pauses > 200 ms per 10 seconds), and jitter (cycle-to-cycle F0 variation).
3. THE Data_Collector SHALL transmit only the extracted acoustic feature vector (not the raw audio) to the Health_ML_Service `POST /voice/analyze` endpoint, to preserve privacy and minimize bandwidth.
4. THE Health_ML_Service SHALL compute a voice anomaly score (0–1) by comparing the submitted feature vector against the user's 30-day acoustic baseline using a Mahalanobis distance metric.
5. THE Health_ML_Service SHALL track acoustic feature trends over 90 days and SHALL flag a `voice_dementia_marker` signal when two or more of the following conditions persist for 14 or more consecutive days: (a) speech rate decreases by more than 20% compared to the 90-day baseline; (b) pause frequency increases by more than 30% compared to the 90-day baseline; (c) F0 standard deviation decreases by more than 25% compared to the 90-day baseline (reduced prosodic variation).
6. WHEN a `voice_dementia_marker` signal is detected, THE Health_ML_Service SHALL emit an Anomaly_Alert with `type: "voice_dementia_marker"` and `severity: "medium"` and SHALL include the specific acoustic trends in the `contributing_factors` array.
7. THE Health_ML_Service SHALL store each voice analysis result in a MySQL `voice_analyses` table with fields `{ user_id, checkin_id, f0_mean, f0_stddev, speech_rate, pause_frequency, jitter, voice_anomaly_score, analyzed_at }`.
8. THE Data_Collector SHALL delete the raw audio recording from device memory immediately after feature extraction is complete and SHALL NOT persist raw audio to IndexedDB_Store or transmit it to any server.
9. WHEN the elder has not opted into voice analysis, THE Checkin_Engine SHALL conduct check-ins in text-only mode and SHALL NOT access the microphone.
