export const ML_API_BASE = import.meta.env.VITE_ML_API_BASE || 'http://localhost:5050';
export const HEALTH_ML_BASE = import.meta.env.VITE_HEALTH_ML_BASE || 'http://localhost:5051';
export const EXPRESS_BASE = import.meta.env.VITE_EXPRESS_BASE || 'http://localhost:3001';

export const getAuthHeaders = () => ({
  'Authorization': `Bearer ${localStorage.getItem('authToken') || ''}`,
  'Content-Type': 'application/json',
});
// ── Location Service (port 5050) ──────────────────────────────────────────
export const getLocationStatus = () =>
  fetch(`${ML_API_BASE}/status`).then(r => r.json());

export const getLocationLog = () =>
  fetch(`${ML_API_BASE}/log`).then(r => r.json());

// ── Health ML Service (port 5051) ─────────────────────────────────────────
export const ingestReading = (reading: {
  user_id: string;
  source: string;
  metric: string;
  value: number;
  unit: string;
  recorded_at: string;
}) =>
  fetch(`${HEALTH_ML_BASE}/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reading),
  }).then(r => r.json());

export const getAnomalies = (userId: string) =>
  fetch(`${HEALTH_ML_BASE}/anomaly/${userId}`).then(r => r.json());

export const getRisk = (userId: string) =>
  fetch(`${HEALTH_ML_BASE}/risk/${userId}`).then(r => r.json());

export const getSyncStatus = (userId: string) =>
  fetch(`${HEALTH_ML_BASE}/sync-status/${userId}`).then(r => r.json());

export const getReport = (userId: string) =>
  fetch(`${HEALTH_ML_BASE}/report/${userId}`).then(r => r.json());

export const initUser = (userId: string) =>
  fetch(`${HEALTH_ML_BASE}/user/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_id: userId }),
  }).then(r => r.json());

// ── Express backend (port 3001) ───────────────────────────────────────────
export const getCaretakerDashboard = (elderId: string, _userIdHeader: string) =>
  fetch(`${EXPRESS_BASE}/api/caretaker/dashboard/${elderId}`, {
    headers: getAuthHeaders(),
  }).then(r => r.json());
export const acknowledgeAlert = (alertId: number, userId: string) =>
  fetch(`${EXPRESS_BASE}/api/alerts/acknowledge`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ alert_id: alertId, user_id: userId }),
  }).then(r => r.json());
