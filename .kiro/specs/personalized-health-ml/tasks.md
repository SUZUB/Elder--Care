# Implementation Plan: Personalized Health ML Monitoring System

## Overview

Incremental implementation of the per-user ML health monitoring system for Guardian Companion. Tasks are ordered so each step produces runnable, integrated code before the next begins. The Python FastAPI microservice, Express routes, React frontend, and PWA service worker are built in parallel tracks that converge at integration checkpoints.

## Tasks

- [x] 1. Database schema and MySQL migrations
  - Add all new tables to `server.js` `initializeDatabase()`: `health_readings`, `anomaly_alerts`, `checkin_responses`, `model_versions`, `weekly_reports`, `location_history`, `user_integrations`, `caretaker_links`, `clinical_notes`, `audit_log`, `user_settings`
  - Add `role ENUM('elder','caretaker','doctor')` column to existing `users` table
  - Use `CREATE TABLE IF NOT EXISTS` for all new tables with the exact column definitions from the design
  - _Requirements: 1.7, 5.2, 6.6, 7.2, 9.4, 10.4, 11.3, 13.5, 13.6_

- [x] 2. Health_ML_Service — FastAPI skeleton and model registry
  - [x] 2.1 Create `ml_backend/health_ml_service.py` with FastAPI app on port 5051
    - Add `GET /health` endpoint returning `{ status: "ok" }`
    - Add `POST /user/init` endpoint that copies `baseline_model.pkl` to `models/personal_{user_id}.pkl`
    - Implement `ModelRegistry` class with lazy-load, 10-minute eviction, and baseline fallback (< 7 days data)
    - Do NOT import from or reference `app.py` or `ensemble_model.pkl`
    - _Requirements: 1.1, 1.2, 1.4, 1.5, 1.6, 1.9_

  - [ ]* 2.2 Write property test for ModelRegistry regression guard (P7)
    - **Property 7: Model Regression Guard**
    - Use `hypothesis` to generate pairs of `(new_f1, previous_f1)` where `new_f1 < previous_f1 * 0.85`
    - Assert that after `FineTuningScheduler._maybe_save_model()` the active `.pkl` file mtime is unchanged
    - **Validates: Requirements 1.8**

  - [x] 2.3 Implement `AnomalyDetector` class with cooldown enforcement
    - Compute anomaly score 0–1 using `IsolationForest.decision_function`
    - Enforce 10-minute cooldown per `(user_id, metric_type)` using an in-memory dict
    - Detect all 5 anomaly types defined in Requirement 7.3
    - _Requirements: 7.1, 7.2, 7.3, 7.6_

  - [ ]* 2.4 Write property test for anomaly score bounds (P2) and cooldown (P3)
    - **Property 2: Anomaly Score Bounds** — for any valid `HealthReading`, assert `0.0 <= score <= 1.0`
    - **Property 3: Cooldown Enforcement** — generate sequences of identical `(user_id, metric)` events within 10 min, assert at most 1 alert emitted
    - **Validates: Requirements 7.1, 7.6**

  - [x] 2.5 Implement `POST /ingest` endpoint with Pydantic validation
    - Parse `HealthReading` pydantic model; return HTTP 422 with `{ field, error, received_value }` on invalid input
    - Call `AnomalyDetector.score()` and POST to Express `/internal/anomaly-alert` if threshold exceeded
    - Write reading to `SQLiteBuffer` (`health_buffer_{user_id}.db`)
    - _Requirements: 7.1, 7.2, 14.4, 14.5_

  - [ ]* 2.6 Write property test for Pydantic round-trip (P8)
    - **Property 8: Pydantic Round-Trip**
    - Use `hypothesis` with `st.builds(HealthReading, ...)` to generate valid instances
    - Assert `HealthReading.model_validate_json(r.model_dump_json()) == r`
    - **Validates: Requirements 14.6**

- [x] 3. Checkpoint — ML service core
  - Ensure all pytest tests pass. Start `health_ml_service.py` manually and verify `GET /health` returns 200. Ask the user if questions arise.

- [x] 4. Health_ML_Service — risk prediction, fine-tuning, and weekly reports
  - [x] 4.1 Implement `RiskPredictor` class and `GET /risk/{user_id}` endpoint
    - Compute 30-day trend scores for 5 categories: `hypertension_risk`, `cardiac_arrhythmia_risk`, `hypoglycemia_risk`, `fall_risk`, `sleep_disorder_risk`
    - Return `{ risk_predictions: null, reason: "insufficient_data" }` when < 7 days data
    - Include `contributing_factors` array (top 3 features) in each prediction
    - _Requirements: 8.1, 8.2, 8.4, 8.5, 8.6_

  - [x] 4.2 Implement `FineTuningScheduler` and `SQLiteBuffer.flush()`
    - Schedule daily retraining at 00:30 using `APScheduler`
    - Load MySQL history + yesterday's SQLite rows, retrain XGBoost, evaluate F1 on 20% hold-out
    - Roll back if `new_f1 < previous_f1 * 0.85`; write `model_versions` row on success
    - Schedule `SQLiteBuffer.flush()` daily at 02:00 to INSERT buffered rows into MySQL `health_readings`
    - _Requirements: 1.3, 1.7, 1.8, 5.7_

  - [x] 4.3 Implement `WeeklyReportGenerator` and `GET /report/{user_id}`
    - Schedule every 7 days at 08:00; defer 24 h if a `critical` alert is active
    - Compute avg/min/max per metric, anomaly counts, check-in compliance rate, risk trend direction, location pattern summary
    - Store JSON in MySQL `weekly_reports`; trigger Nodemailer email via Express
    - _Requirements: 11.1, 11.2, 11.3, 11.4_

  - [x] 4.4 Add `GET /sync-status/{user_id}` and `POST /checkin/trigger` endpoints
    - `/sync-status` returns `{ last_sync_at, pending_rows, next_sync_at }` from SQLite buffer state
    - `/checkin/trigger` evaluates the 4 trigger conditions and returns the selected question string
    - _Requirements: 5.8, 9.1, 9.2_

- [x] 5. Express backend — new routes and Checkin_Engine worker
  - [x] 5.1 Add new Express routes to `server.js`
    - `POST /internal/anomaly-alert` — store in MySQL `anomaly_alerts`, forward high/critical to Telegram, trigger Checkin_Engine for inactivity/location types
    - `GET /api/health/vitals/:userId` — query latest readings per metric from `health_readings`
    - `GET /api/health/risk/:userId` — proxy to Health_ML_Service `/risk/{user_id}`
    - `GET /api/health/sync-status/:userId` — proxy to Health_ML_Service
    - `POST /api/health/checkin-response` — INSERT into `checkin_responses`
    - `GET /api/caretaker/dashboard/:userId` — aggregate location, vitals, alerts, check-ins, risk scores
    - `POST /api/location/update` — INSERT into `location_history` (max once per 30 s enforced server-side)
    - `POST /api/user/created` — call Health_ML_Service `POST /user/init`
    - `GET /api/health/report/:userId` — return latest `weekly_reports` row
    - `POST /api/alerts/acknowledge` — set `acknowledged_at` on `anomaly_alerts`
    - Add audit logging middleware that writes to `audit_log` for all `/api/health/*` and `/api/caretaker/*` routes
    - _Requirements: 7.4, 8.3, 9.4, 10.1, 10.4, 10.6, 13.5, 13.6_

  - [x] 5.2 Implement Checkin_Engine as a `worker_threads` Worker in `server.js`
    - Poll MySQL every 60 seconds for the 4 trigger conditions (Req 9.1 a–d)
    - Enforce max 3 prompts per user per hour
    - Emit check-in prompt via SSE (`/api/checkin/stream/:userId`) and call Health_ML_Service `/checkin/trigger`
    - Escalate via Telegram after 5-minute no-response timeout
    - _Requirements: 9.1, 9.3, 9.5, 9.6, 12.6_

  - [x] 5.3 Add role-based access control middleware
    - Protect `/api/caretaker/*` routes — only `caretaker` or `doctor` roles allowed
    - Protect `/api/health/*` routes — enforce `caretaker_links` ownership check
    - Redirect `elder` role requests to `/dashboard`
    - _Requirements: 10.1, 13.5_

  - [x] 5.4 Add static fallback threshold logic to Express
    - When Health_ML_Service is unreachable, apply HR > 120 bpm and systolic > 160 mmHg thresholds to incoming readings
    - Emit alerts based on static thresholds and store in `anomaly_alerts`
    - _Requirements: 7.7_

- [x] 6. Checkpoint — Backend integration
  - Ensure all new Express routes return correct status codes. Verify Checkin_Engine worker starts without blocking the main event loop. Ask the user if questions arise.

- [x] 7. Frontend — core data layer libraries
  - [x] 7.1 Create `src/lib/healthDataCollector.ts`
    - Open IndexedDB `guardian_health_db` v1 with `health_readings` object store using the `idb` library
    - Implement `writeReading()`, `getUnsynced()`, `markSynced()`, `countRows()`
    - Implement `startGoogleFitPolling()` — OAuth 2.0 token refresh + Aggregate API poll every 15 min with exponential backoff on 429
    - Implement `connectBLEDevice()` and `startBLEHeartRateStream()` — Web Bluetooth, median per 60 s, reconnect every 30 s
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 4.1, 4.2, 4.3, 4.4, 5.1_

  - [ ]* 7.2 Write property test for health reading round-trip (P1)
    - **Property 1: Health Reading Round-Trip Integrity**
    - Use `fast-check` to generate arbitrary `HealthReading` objects with valid field ranges
    - Assert `JSON.parse(JSON.stringify(reading))` deep-equals the original (no type coercion, no timezone shift)
    - **Validates: Requirements 14.1, 14.3**

  - [x] 7.3 Create `src/lib/syncAgent.ts`
    - Implement `checkAndSync()` — read `last_sync_timestamp` from localStorage, batch unsynced IndexedDB rows, POST to Express `/api/health/sync`
    - Trigger immediate sync when `countRows() > 50000`
    - Aggregate BLE readings into hourly summaries (min, max, mean, stddev) before sending
    - Implement exponential backoff (5 min initial, 3 retries) on MySQL connection errors
    - _Requirements: 5.2, 5.3, 5.4, 5.5, 5.6_

  - [ ]* 7.4 Write property test for sync idempotency (P6)
    - **Property 6: Sync Idempotency**
    - Seed IndexedDB with N unsynced rows, call `syncAgent.checkAndSync()` twice
    - Assert MySQL row count equals N (no duplicates)
    - **Validates: Requirements 5.2, 5.3**

  - [x] 7.5 Create `src/lib/locationAggregator.ts`
    - Implement `getLocation()` with the 3-layer priority cascade: Layer 1 polls `http://localhost:5050/status` every 2 s; Layer 2 uses `navigator.geolocation` with `enableHighAccuracy: true`; Layer 3 calls `http://ip-api.com/json`
    - Implement `haversineDistance()` and `classifyGPS()` (< 500 m → `outdoor_nearby`, ≥ 500 m → `outdoor_away`)
    - Implement `startContinuousTracking()` — POST unified location to Express `/api/location/update` at most once per 30 s
    - Emit `location_change` event when transitioning from indoor to `outdoor_away`
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 6.8_

  - [ ]* 7.6 Write property test for location layer priority (P5)
    - **Property 5: Location Layer Priority**
    - Generate scenarios where WiFi fingerprint model is ready and returns a valid room
    - Assert `getLocation()` always returns `layer: "wifi_fingerprint"` in those scenarios
    - **Validates: Requirements 6.1, 6.8**

  - [x] 7.7 Create `src/lib/checkinEngine.ts`
    - Implement `evaluateTriggers()` — call Express SSE endpoint `/api/checkin/stream/:userId`
    - Implement `submitResponse()` — POST to `/api/health/checkin-response`
    - Implement `registerServiceWorker()` and `requestPushPermission()` using Web Push API
    - _Requirements: 9.3, 9.4, 9.7, 12.1, 12.2_

  - [x] 7.8 Update `src/lib/mlApi.ts`
    - Add typed fetch helpers for all Health_ML_Service endpoints on port 5051: `ingestReading()`, `getAnomalies()`, `getRisk()`, `getSyncStatus()`, `getReport()`, `initUser()`
    - _Requirements: 7.1, 8.6, 5.8_

- [x] 8. Checkpoint — Frontend data layer
  - Run `vitest --run` and confirm all property tests pass. Verify IndexedDB writes in browser DevTools. Ask the user if questions arise.

- [x] 9. Frontend — new UI components
  - [x] 9.1 Create `src/components/CheckinOverlay.tsx`
    - Fixed bottom-right card: `rounded-3xl border border-cyan-300/30 bg-slate-900/95 p-5 shadow-xl`
    - Display question text and quick-reply buttons: "I'm okay", "Need help", "Call caretaker"
    - Auto-dismiss after 5-minute timeout; call `checkinEngine.submitResponse()` on reply
    - Dispatch AI message to `CompanionChat` via `dispatchAssistantAction`
    - _Requirements: 9.2, 9.3, 9.7, 9.8_

  - [x] 9.2 Create `src/components/DeviceConnector.tsx`
    - Google Fit OAuth button (opens authorization URL, stores refresh token via Express)
    - BLE scan + pair button using `healthDataCollector.connectBLEDevice()`
    - iOS HealthKit section (companion endpoint instructions)
    - Per-source connection status badges
    - _Requirements: 2.1, 3.1, 4.1, 4.5_

  - [x] 9.3 Create `src/components/HealthMLStatus.tsx`
    - Small status badge: model confidence level (`baseline` / `personalized`), last sync time, pending row count
    - Fetch from `mlApi.getSyncStatus()` every 30 s
    - Show "Google Fit: Disconnected" indicator when API unreachable > 30 min
    - _Requirements: 1.4, 1.5, 2.6, 5.8_

  - [x] 9.4 Create `src/pages/CaretakerDashboard.tsx` at route `/dashboard/caretaker`
    - Role guard: redirect `elder` role to `/dashboard`
    - Layout with 6 panels (Current Location, Active Anomaly Alerts, Latest Vitals, Risk Prediction Summary, Recent Check-in Responses, Weekly Report)
    - Use `useQuery` with `refetchInterval: 10000` for all panels
    - Full-screen alert banner with audible sound for `high` severity alerts
    - "Acknowledge" button calls `POST /api/alerts/acknowledge`
    - Tabbed/card layout when caretaker monitors multiple elders
    - "Clinical Notes" panel for `doctor` role — free-text annotation stored via new Express route
    - "Download PDF" button using `jsPDF`
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 11.5_

  - [x] 9.5 Update `src/pages/DashboardSettings.tsx`
    - Add `DeviceConnector` component section
    - Add granular consent toggles for each data type and source (heart rate, BP, SpO2, steps, sleep, location × Google Fit, HealthKit, BLE, GPS, IP geolocation)
    - Wire consent changes to `healthDataCollector` — stop collection and delete local rows within 60 s of revocation
    - _Requirements: 13.1, 13.2, 13.3_

  - [x] 9.6 Update `src/pages/HealthVitals.tsx`
    - Add device-sourced data display section showing readings from IndexedDB alongside manual entries
    - Show per-metric permission status for HealthKit denials
    - _Requirements: 3.4, 5.1_

  - [x] 9.7 Update `src/pages/LocationMap.tsx`
    - Integrate `locationAggregator.startContinuousTracking()` to replace static location display
    - Show current layer badge (`WiFi`, `GPS`, `IP`) and accuracy string
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5_

  - [x] 9.8 Update `src/App.tsx`
    - Add route `/dashboard/caretaker` → `<CaretakerDashboard />`
    - Wrap with `<RequireAuth>`
    - _Requirements: 10.1_

- [x] 10. Checkpoint — UI components
  - Run `vitest --run`. Verify `CaretakerDashboard` renders without errors and role guard redirects work. Ask the user if questions arise.

- [x] 11. PWA service worker
  - [x] 11.1 Create `public/sw.js`
    - Handle `install` event — cache app shell assets
    - Handle `activate` event — clean old caches
    - Handle `push` event — display check-in notification using `showNotification()`
    - Handle `notificationclick` event — open app to check-in overlay
    - Handle `sync` event with tag `health-sync` — retry failed IndexedDB→MySQL sync via `fetch`
    - _Requirements: 12.1, 12.2, 12.3_

  - [x] 11.2 Register service worker and request persistent storage in `src/main.tsx`
    - Add `navigator.serviceWorker.register('/sw.js')` guard
    - Call `navigator.storage.persist()` after registration
    - _Requirements: 12.1, 12.4_

- [x] 12. Data privacy and consent enforcement
  - [x] 12.1 Implement consent revocation in `healthDataCollector.ts`
    - When a data type is revoked, call `deleteByType(userId, metric)` to purge IndexedDB rows within 60 s
    - Block `writeReading()` for revoked types
    - _Requirements: 13.2, 13.3_

  - [x] 12.2 Implement AES-256 encryption for Personal_Model files in `health_ml_service.py`
    - Encrypt `.pkl` files at rest using `cryptography` library with key from `MODEL_ENCRYPTION_KEY` env var
    - Decrypt on load in `ModelRegistry`
    - _Requirements: 13.4_

- [x] 13. Add `package.json` dependencies
  - Add `idb` for IndexedDB access
  - Add `jspdf` for PDF generation in CaretakerDashboard
  - Add `fast-check` (devDependency) for property-based tests
  - _Requirements: 5.1, 11.5_

- [x] 14. Final checkpoint — end-to-end wiring
  - Verify the full data flow: BLE/Google Fit reading → IndexedDB → `POST /ingest` → AnomalyDetector → Express webhook → Telegram notification
  - Verify check-in flow: trigger condition → Checkin_Engine worker → SSE → CheckinOverlay → response stored in MySQL
  - Verify caretaker dashboard loads all 6 panels with live data
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP
- The Location_Service (`app.py`, port 5050) must remain completely untouched throughout
- `health_ml_service.py` must never import from `app.py` or reference `ensemble_model.pkl`
- Property tests (P1–P8) map directly to the Correctness Properties in `design.md`
- All new Express routes must write to `audit_log` for health data access
- Model files are stored under `ml_backend/models/` — create this directory before task 2
