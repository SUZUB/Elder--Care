import { healthDataCollector, type HealthReading } from './healthDataCollector';

const EXPRESS_BASE = import.meta.env.VITE_EXPRESS_BASE || 'http://localhost:3001';
const LAST_SYNC_KEY = 'guardian_last_sync';
const SYNC_INTERVAL_DAYS = 7;

export interface SyncResult {
  synced: number;
  skipped: number;
  error?: string;
}

export class SyncAgent {
  async checkAndSync(userId: string): Promise<SyncResult> {
    const lastSync = localStorage.getItem(`${LAST_SYNC_KEY}_${userId}`);
    const daysSince = lastSync
      ? (Date.now() - new Date(lastSync).getTime()) / 86400000
      : Infinity;

    const rowCount = await healthDataCollector.countRows(userId);

    if (daysSince < SYNC_INTERVAL_DAYS && rowCount < 50000) {
      return { synced: 0, skipped: rowCount };
    }

    return this.forceSync(userId);
  }

  async forceSync(userId: string): Promise<SyncResult> {
    const unsynced = await healthDataCollector.getUnsynced(userId);
    if (unsynced.length === 0) return { synced: 0, skipped: 0 };

    // Aggregate BLE readings into hourly summaries
    const bleReadings = unsynced.filter(r => r.source === 'ble');
    const nonBleReadings = unsynced.filter(r => r.source !== 'ble');
    const aggregated = this._aggregateBLE(bleReadings);
    const payload = [...nonBleReadings, ...aggregated];

    let delay = 5 * 60 * 1000;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`${EXPRESS_BASE}/api/health/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: userId, readings: payload }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const ids = unsynced.map(r => r.id!).filter(Boolean);
        await healthDataCollector.markSynced(ids);
        localStorage.setItem(`${LAST_SYNC_KEY}_${userId}`, new Date().toISOString());
        return { synced: payload.length, skipped: 0 };
      } catch {
        if (attempt < 2) await new Promise(r => setTimeout(r, delay));
        delay *= 2;
      }
    }
    return { synced: 0, skipped: unsynced.length, error: 'Sync failed after 3 retries' };
  }

  getNextSyncDate(userId: string): Date {
    const lastSync = localStorage.getItem(`${LAST_SYNC_KEY}_${userId}`);
    if (!lastSync) return new Date();
    return new Date(new Date(lastSync).getTime() + SYNC_INTERVAL_DAYS * 86400000);
  }

  private _aggregateBLE(readings: HealthReading[]): Omit<HealthReading, 'id'>[] {
    // Group by metric + hour
    const buckets: Record<string, number[]> = {};
    for (const r of readings) {
      const hour = new Date(r.recorded_at).toISOString().slice(0, 13);
      const key = `${r.metric}_${hour}`;
      if (!buckets[key]) buckets[key] = [];
      buckets[key].push(r.value);
    }
    return Object.entries(buckets).map(([key, values]) => {
      const underscoreIdx = key.indexOf('_');
      const metric = key.slice(0, underscoreIdx) as HealthReading['metric'];
      const hour = key.slice(underscoreIdx + 1);
      const sorted = [...values].sort((a, b) => a - b);
      return {
        user_id: readings[0]?.user_id ?? '',
        source: 'ble' as const,
        metric,
        value: sorted[Math.floor(sorted.length / 2)], // median
        unit: metric === 'heart_rate' ? 'bpm' : '',
        recorded_at: `${hour}:00:00.000Z`,
        synced: false,
      };
    });
  }
}

export const syncAgent = new SyncAgent();
