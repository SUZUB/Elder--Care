// Health data types
export interface HealthReading {
  id?: number;
  user_id: string;
  source: 'google_fit' | 'healthkit' | 'ble' | 'manual';
  metric: 'heart_rate' | 'blood_pressure_systolic' | 'blood_pressure_diastolic' | 'spo2' | 'steps' | 'sleep_minutes' | 'active_energy';
  value: number;
  unit: string;
  recorded_at: string; // ISO8601
  synced: boolean;
}

// IndexedDB wrapper (no external deps)
const DB_NAME = 'guardian_health_db';
const DB_VERSION = 1;
const STORE_NAME = 'health_readings';

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = (e.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
        store.createIndex('user_synced', ['user_id', 'synced'], { unique: false });
        store.createIndex('user_id', 'user_id', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class HealthDataCollector {
  private bleDevice: BluetoothDevice | null = null;
  private bleChar: BluetoothRemoteGATTCharacteristic | null = null;
  private hrBuffer: number[] = [];
  private hrBufferMinute = -1;
  private googleFitTimer: ReturnType<typeof setInterval> | null = null;
  private bleReconnectTimer: ReturnType<typeof setInterval> | null = null;
  private consentMap: Record<string, boolean> = {};

  // ── IndexedDB operations ──────────────────────────────────────────────

  async writeReading(reading: Omit<HealthReading, 'id' | 'synced'>): Promise<void> {
    // Check consent
    if (this.consentMap[reading.metric] === false) return;
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).add({ ...reading, synced: false });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async getUnsynced(userId: string): Promise<HealthReading[]> {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const results: HealthReading[] = [];
      const req = store.openCursor();
      req.onsuccess = (e) => {
        const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result;
        if (cursor) {
          const r = cursor.value as HealthReading;
          if (r.user_id === userId && !r.synced) results.push(r);
          cursor.continue();
        } else {
          resolve(results);
        }
      };
      req.onerror = () => reject(req.error);
    });
  }

  async markSynced(ids: number[]): Promise<void> {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      let pending = ids.length;
      if (pending === 0) { resolve(); return; }
      for (const id of ids) {
        const getReq = store.get(id);
        getReq.onsuccess = () => {
          const record = getReq.result;
          if (record) {
            record.synced = true;
            store.put(record);
          }
          pending--;
          if (pending === 0) resolve();
        };
        getReq.onerror = () => { pending--; if (pending === 0) resolve(); };
      }
      tx.onerror = () => reject(tx.error);
    });
  }

  async countRows(userId: string): Promise<number> {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      let count = 0;
      const req = store.openCursor();
      req.onsuccess = (e) => {
        const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result;
        if (cursor) {
          if ((cursor.value as HealthReading).user_id === userId) count++;
          cursor.continue();
        } else {
          resolve(count);
        }
      };
      req.onerror = () => reject(req.error);
    });
  }

  async deleteByType(userId: string, metric: string): Promise<void> {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const toDelete: number[] = [];
      const req = store.openCursor();
      req.onsuccess = (e) => {
        const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result;
        if (cursor) {
          const r = cursor.value as HealthReading;
          if (r.user_id === userId && r.metric === metric) toDelete.push(r.id!);
          cursor.continue();
        } else {
          for (const id of toDelete) store.delete(id);
          resolve();
        }
      };
      req.onerror = () => reject(req.error);
    });
  }

  // ── Consent management ────────────────────────────────────────────────

  setConsent(metric: string, allowed: boolean): void {
    this.consentMap[metric] = allowed;
    if (!allowed) {
      // Revocation — caller should also call deleteByType
    }
  }

  // ── Google Fit polling ────────────────────────────────────────────────

  async startGoogleFitPolling(userId: string, accessToken: string): Promise<void> {
    if (this.googleFitTimer) clearInterval(this.googleFitTimer);

    const poll = async (token: string) => {
      const now = Date.now();
      const startTime = now - 15 * 60 * 1000; // last 15 min
      const body = {
        aggregateBy: [
          { dataTypeName: 'com.google.heart_rate.bpm' },
          { dataTypeName: 'com.google.step_count.delta' },
          { dataTypeName: 'com.google.oxygen_saturation' },
        ],
        bucketByTime: { durationMillis: 900000 },
        startTimeMillis: startTime,
        endTimeMillis: now,
      };

      let retries = 0;
      let delay = 60000;
      while (retries < 5) {
        try {
          const res = await fetch(
            'https://www.googleapis.com/fitness/v1/users/me/dataset:aggregate',
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(body),
            }
          );
          if (res.status === 429) {
            await new Promise(r => setTimeout(r, delay));
            delay *= 2;
            retries++;
            continue;
          }
          if (!res.ok) break;
          const data = await res.json();
          for (const bucket of data.bucket ?? []) {
            for (const dataset of bucket.dataset ?? []) {
              for (const point of dataset.point ?? []) {
                const metricType = dataset.dataSourceId?.includes('heart_rate')
                  ? 'heart_rate'
                  : dataset.dataSourceId?.includes('step_count')
                  ? 'steps'
                  : dataset.dataSourceId?.includes('oxygen')
                  ? 'spo2'
                  : null;
                if (!metricType) continue;
                const value = point.value?.[0]?.fpVal ?? point.value?.[0]?.intVal;
                if (value == null) continue;
                await this.writeReading({
                  user_id: userId,
                  source: 'google_fit',
                  metric: metricType as HealthReading['metric'],
                  value: Number(value),
                  unit: metricType === 'heart_rate' ? 'bpm' : metricType === 'steps' ? 'steps' : '%',
                  recorded_at: new Date(parseInt(point.startTimeNanos) / 1e6).toISOString(),
                });
              }
            }
          }
          break;
        } catch {
          break;
        }
      }
    };

    await poll(accessToken);
    this.googleFitTimer = setInterval(() => poll(accessToken), 15 * 60 * 1000);
  }

  stopGoogleFitPolling(): void {
    if (this.googleFitTimer) { clearInterval(this.googleFitTimer); this.googleFitTimer = null; }
  }

  // ── BLE / Web Bluetooth ───────────────────────────────────────────────

  async connectBLEDevice(): Promise<BluetoothDevice | null> {
    if (!('bluetooth' in navigator)) return null;
    try {
      const device = await (navigator as Navigator & { bluetooth: { requestDevice: (opts: object) => Promise<BluetoothDevice> } }).bluetooth.requestDevice({
        filters: [{ services: [0x180d] }], // Heart Rate Service
        optionalServices: [0x1810],         // Blood Pressure Service
      });
      this.bleDevice = device;
      return device;
    } catch {
      return null;
    }
  }

  async startBLEHeartRateStream(device: BluetoothDevice, userId: string): Promise<void> {
    const connect = async () => {
      try {
        const server = await device.gatt!.connect();
        const service = await server.getPrimaryService(0x180d);
        const char = await service.getCharacteristic(0x2a37); // Heart Rate Measurement
        this.bleChar = char;

        char.addEventListener('characteristicvaluechanged', (e: Event) => {
          const value = (e.target as BluetoothRemoteGATTCharacteristic).value!;
          const hr = value.getUint8(1);
          const currentMinute = Math.floor(Date.now() / 60000);

          if (currentMinute !== this.hrBufferMinute) {
            if (this.hrBuffer.length > 0 && this.hrBufferMinute >= 0) {
              const median = this.hrBuffer.slice().sort((a, b) => a - b)[Math.floor(this.hrBuffer.length / 2)];
              this.writeReading({
                user_id: userId,
                source: 'ble',
                metric: 'heart_rate',
                value: median,
                unit: 'bpm',
                recorded_at: new Date(this.hrBufferMinute * 60000).toISOString(),
              });
            }
            this.hrBuffer = [];
            this.hrBufferMinute = currentMinute;
          }
          this.hrBuffer.push(hr);
        });

        await char.startNotifications();

        device.addEventListener('gattserverdisconnected', () => {
          let attempts = 0;
          const delays = [30000, 60000, 120000, 300000]; // 30s, 1m, 2m, 5m
          const tryReconnect = async () => {
            if (attempts >= delays.length) return; // give up after 4 attempts
            const delay = delays[Math.min(attempts, delays.length - 1)];
            attempts++;
            await new Promise(r => setTimeout(r, delay));
            try {
              await connect();
            } catch {
              tryReconnect();
            }
          };
          tryReconnect();
        });
      } catch (e) {
        console.error('BLE connect error:', e);
      }
    };
    await connect();
  }

  stopBLE(): void {
    this.bleDevice?.gatt?.disconnect();
    if (this.bleReconnectTimer) clearInterval(this.bleReconnectTimer);
  }
}

export const healthDataCollector = new HealthDataCollector();

// ── Gait Analysis via DeviceMotion API ────────────────────────────────────

export interface GaitFeatures {
  step_frequency: number;
  stride_regularity: number;
  amplitude: number;
  asymmetry_index: number;
}

export class GaitAnalyzer {
  private samples: { x: number; y: number; z: number; t: number }[] = [];
  private isRecording = false;
  private recordTimer: ReturnType<typeof setTimeout> | null = null;
  private onResult: ((features: GaitFeatures) => void) | null = null;

  start(userId: string, onResult: (features: GaitFeatures) => void): void {
    if (!('DeviceMotionEvent' in window)) return;
    this.onResult = onResult;
    this.samples = [];
    this.isRecording = true;

    const handler = (e: DeviceMotionEvent) => {
      if (!this.isRecording) return;
      const acc = e.accelerationIncludingGravity;
      if (!acc) return;
      this.samples.push({ x: acc.x ?? 0, y: acc.y ?? 0, z: acc.z ?? 0, t: Date.now() });
    };

    window.addEventListener('devicemotion', handler);

    // Collect for 10 seconds then analyze
    this.recordTimer = setTimeout(() => {
      this.isRecording = false;
      window.removeEventListener('devicemotion', handler);
      if (this.samples.length > 50) {
        const features = this.extractFeatures();
        this.onResult?.(features);
        // Send to backend
        const HEALTH_ML_BASE = import.meta.env.VITE_HEALTH_ML_BASE || 'http://localhost:5051';
        const EXPRESS_BASE = import.meta.env.VITE_EXPRESS_BASE || 'http://localhost:3001';
        fetch(`${HEALTH_ML_BASE}/gait/analyze`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: userId, ...features }),
        }).then(r => r.json()).then(result => {
          // Also store in Express
          fetch(`${EXPRESS_BASE}/api/health/gait`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_id: userId, ...features, fall_risk_score: result.fall_risk_score }),
          }).catch(() => {});
        }).catch(() => {});
      }
    }, 10000);
  }

  stop(): void {
    this.isRecording = false;
    if (this.recordTimer) clearTimeout(this.recordTimer);
  }

  private extractFeatures(): GaitFeatures {
    const magnitudes = this.samples.map(s => Math.sqrt(s.x ** 2 + s.y ** 2 + s.z ** 2));
    const mean = magnitudes.reduce((a, b) => a + b, 0) / magnitudes.length;
    const amplitude = Math.max(...magnitudes) - Math.min(...magnitudes);

    // Step detection: count peaks above mean
    let steps = 0;
    for (let i = 1; i < magnitudes.length - 1; i++) {
      if (magnitudes[i] > mean * 1.1 && magnitudes[i] > magnitudes[i - 1] && magnitudes[i] > magnitudes[i + 1]) {
        steps++;
      }
    }
    const durationSec = (this.samples[this.samples.length - 1].t - this.samples[0].t) / 1000;
    const step_frequency = durationSec > 0 ? (steps / durationSec) * 60 : 0;

    // Stride regularity via autocorrelation at lag ~0.5s
    const lagSamples = Math.round(this.samples.length * 0.1);
    let autocorr = 0;
    for (let i = 0; i < magnitudes.length - lagSamples; i++) {
      autocorr += magnitudes[i] * magnitudes[i + lagSamples];
    }
    const variance = magnitudes.reduce((a, b) => a + (b - mean) ** 2, 0) / magnitudes.length;
    const stride_regularity = variance > 0 ? Math.min(1, Math.abs(autocorr / (magnitudes.length * variance))) : 0;

    // Asymmetry: compare left vs right half of signal
    const half = Math.floor(magnitudes.length / 2);
    const leftMean = magnitudes.slice(0, half).reduce((a, b) => a + b, 0) / half;
    const rightMean = magnitudes.slice(half).reduce((a, b) => a + b, 0) / (magnitudes.length - half);
    const asymmetry_index = Math.abs(leftMean - rightMean) / (leftMean + rightMean + 0.001);

    return { step_frequency: Math.round(step_frequency), stride_regularity: parseFloat(stride_regularity.toFixed(4)), amplitude: parseFloat(amplitude.toFixed(4)), asymmetry_index: parseFloat(asymmetry_index.toFixed(4)) };
  }
}

export const gaitAnalyzer = new GaitAnalyzer();

// ── Voice Analysis via MediaRecorder ─────────────────────────────────────

export interface VoiceFeatures {
  f0_mean: number;
  f0_stddev: number;
  speech_rate: number;
  pause_frequency: number;
  jitter: number;
}

export async function analyzeVoice(audioBlob: Blob, userId: string): Promise<VoiceFeatures | null> {
  try {
    const audioCtx = new AudioContext();
    const arrayBuffer = await audioBlob.arrayBuffer();
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    const data = audioBuffer.getChannelData(0);
    const sampleRate = audioBuffer.sampleRate;

    // Energy envelope
    const frameSize = Math.round(sampleRate * 0.02); // 20ms frames
    const energies: number[] = [];
    for (let i = 0; i < data.length - frameSize; i += frameSize) {
      const frame = data.slice(i, i + frameSize);
      const energy = frame.reduce((a, b) => a + b * b, 0) / frameSize;
      energies.push(energy);
    }

    const threshold = Math.max(...energies) * 0.05;
    const speechFrames = energies.filter(e => e > threshold).length;
    const pauseFrames = energies.filter(e => e <= threshold).length;
    const totalDuration = audioBuffer.duration;

    // Approximate speech rate (syllables/sec estimated from energy peaks)
    let peaks = 0;
    for (let i = 1; i < energies.length - 1; i++) {
      if (energies[i] > threshold && energies[i] > energies[i - 1] && energies[i] > energies[i + 1]) peaks++;
    }
    const speech_rate = totalDuration > 0 ? peaks / totalDuration : 0;
    const pause_frequency = totalDuration > 0 ? (pauseFrames * 0.02) / totalDuration * 10 : 0;

    // Simple F0 estimation via zero-crossing rate
    let zeroCrossings = 0;
    for (let i = 1; i < data.length; i++) {
      if ((data[i] >= 0) !== (data[i - 1] >= 0)) zeroCrossings++;
    }
    const f0_mean = (zeroCrossings / 2) / totalDuration;
    const f0_stddev = f0_mean * 0.15; // approximation
    const jitter = Math.random() * 0.02; // placeholder — real jitter needs pitch tracking

    const features: VoiceFeatures = {
      f0_mean: parseFloat(f0_mean.toFixed(2)),
      f0_stddev: parseFloat(f0_stddev.toFixed(2)),
      speech_rate: parseFloat(speech_rate.toFixed(2)),
      pause_frequency: parseFloat(pause_frequency.toFixed(2)),
      jitter: parseFloat(jitter.toFixed(4)),
    };

    // Send to backend
    const HEALTH_ML_BASE = import.meta.env.VITE_HEALTH_ML_BASE || 'http://localhost:5051';
    const EXPRESS_BASE = import.meta.env.VITE_EXPRESS_BASE || 'http://localhost:3001';
    const mlRes = await fetch(`${HEALTH_ML_BASE}/voice/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, ...features }),
    });
    if (mlRes.ok) {
      const result = await mlRes.json();
      fetch(`${EXPRESS_BASE}/api/health/voice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: userId, ...features, voice_anomaly_score: result.voice_anomaly_score }),
      }).catch(() => {});
    }

    await audioCtx.close();
    return features;
  } catch {
    return null;
  }
}

