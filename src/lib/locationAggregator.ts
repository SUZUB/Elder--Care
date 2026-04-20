const ML_API_BASE = import.meta.env.VITE_ML_API_BASE || 'http://localhost:5050';
const EXPRESS_BASE = import.meta.env.VITE_EXPRESS_BASE || 'http://localhost:3001';

export interface UnifiedLocation {
  layer: 'wifi_fingerprint' | 'gps' | 'ip_geolocation';
  source: string;
  room: string | null;
  coordinates: { lat: number; lng: number } | null;
  accuracy: string;
  timestamp: string;
}

export class LocationAggregator {
  private trackingTimer: ReturnType<typeof setInterval> | null = null;
  private lastWriteTime = 0;

  async getLocation(homeLat?: number, homeLng?: number): Promise<UnifiedLocation> {
    // Layer 1: WiFi fingerprint
    try {
      const res = await fetch(`${ML_API_BASE}/status`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const data = await res.json();
        if (data.location_model_ready !== false && data.location && data.location !== 'Calibrating...') {
          return {
            layer: 'wifi_fingerprint',
            source: 'wifi_fingerprint_model',
            room: data.location,
            coordinates: null,
            accuracy: `${data.confidence?.toFixed(1) ?? '?'}%`,
            timestamp: new Date().toISOString(),
          };
        }
      }
    } catch { /* fall through */ }

    // Layer 2: GPS
    if (navigator.geolocation) {
      try {
        const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, {
            enableHighAccuracy: true,
            timeout: 10000,
          });
        });
        const { latitude: lat, longitude: lng } = pos.coords;
        let classification = 'outdoor';
        if (homeLat != null && homeLng != null) {
          const dist = this.haversineDistance(lat, lng, homeLat, homeLng);
          classification = dist < 500 ? 'outdoor_nearby' : 'outdoor_away';
        }
        return {
          layer: 'gps',
          source: 'browser_geolocation',
          room: classification,
          coordinates: { lat, lng },
          accuracy: `~${Math.round(pos.coords.accuracy)}m`,
          timestamp: new Date().toISOString(),
        };
      } catch { /* fall through */ }
    }

    // Layer 3: IP geolocation
    try {
      const res = await fetch('http://ip-api.com/json', { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const data = await res.json();
        return {
          layer: 'ip_geolocation',
          source: 'ip_api',
          room: `${data.city ?? ''}, ${data.regionName ?? ''}`.trim().replace(/^,\s*/, ''),
          coordinates: data.lat && data.lon ? { lat: data.lat, lng: data.lon } : null,
          accuracy: 'city',
          timestamp: new Date().toISOString(),
        };
      }
    } catch { /* fall through */ }

    return {
      layer: 'ip_geolocation',
      source: 'fallback',
      room: 'Unknown',
      coordinates: null,
      accuracy: 'unknown',
      timestamp: new Date().toISOString(),
    };
  }

  async startContinuousTracking(userId: string, homeLat?: number, homeLng?: number): Promise<void> {
    if (this.trackingTimer) clearInterval(this.trackingTimer);

    const update = async () => {
      const loc = await this.getLocation(homeLat, homeLng);
      const now = Date.now();
      if (now - this.lastWriteTime < 30000) return; // max once per 30s
      this.lastWriteTime = now;
      try {
        await fetch(`${EXPRESS_BASE}/api/location/update`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user_id: userId,
            layer: loc.layer,
            source: loc.source,
            room: loc.room,
            latitude: loc.coordinates?.lat ?? null,
            longitude: loc.coordinates?.lng ?? null,
            accuracy: loc.accuracy,
          }),
        });
      } catch { /* non-blocking */ }
    };

    await update();
    this.trackingTimer = setInterval(update, 2000);
  }

  stopTracking(): void {
    if (this.trackingTimer) { clearInterval(this.trackingTimer); this.trackingTimer = null; }
  }

  haversineDistance(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const R = 6371000; // metres
    const φ1 = (lat1 * Math.PI) / 180;
    const φ2 = (lat2 * Math.PI) / 180;
    const Δφ = ((lat2 - lat1) * Math.PI) / 180;
    const Δλ = ((lng2 - lng1) * Math.PI) / 180;
    const a = Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  classifyGPS(lat: number, lng: number, homeLat: number, homeLng: number): string {
    return this.haversineDistance(lat, lng, homeLat, homeLng) < 500 ? 'outdoor_nearby' : 'outdoor_away';
  }
}

export const locationAggregator = new LocationAggregator();
