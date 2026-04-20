import { useEffect, useState } from "react";
import DashboardShell from "@/components/DashboardShell";
import FallDetectionVideo from "@/components/FallDetectionVideo";
import LocationLog from "@/components/LocationLog";
import LocationTracker from "@/components/LocationTracker";
import { locationAggregator, type UnifiedLocation } from "@/lib/locationAggregator";
import { MapPin, Wifi, Navigation, Globe } from "lucide-react";

const layerLabel: Record<string, string> = {
  wifi_fingerprint: "WiFi Fingerprint",
  gps: "GPS",
  ip_geolocation: "IP Geolocation",
};

const layerIcon = (layer: string) => {
  if (layer === "wifi_fingerprint") return <Wifi className="h-4 w-4 text-cyan-300" />;
  if (layer === "gps") return <Navigation className="h-4 w-4 text-emerald-300" />;
  return <Globe className="h-4 w-4 text-slate-400" />;
};

const LocationMap = () => {
  const [unified, setUnified] = useState<UnifiedLocation | null>(null);
  const userId = localStorage.getItem("authUserId") || "1";

  useEffect(() => {
    locationAggregator.startContinuousTracking(userId);
    const interval = setInterval(async () => {
      const loc = await locationAggregator.getLocation();
      setUnified(loc);
    }, 2000);
    return () => {
      clearInterval(interval);
      locationAggregator.stopTracking();
    };
  }, [userId]);

  return (
    <DashboardShell>
      {/* 3-layer location status */}
      {unified && (
        <div className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
          <div className="mb-3 flex items-center gap-2">
            <MapPin className="h-4 w-4 text-cyan-300" />
            <h2 className="text-lg font-semibold text-slate-100">Location (3-Layer)</h2>
            <span className="ml-auto flex items-center gap-1.5 rounded-full border border-white/15 bg-slate-800/60 px-2 py-0.5 text-xs text-slate-300">
              {layerIcon(unified.layer)}
              {layerLabel[unified.layer] ?? unified.layer}
            </span>
          </div>
          <p className="text-2xl font-bold text-cyan-100">{unified.room ?? "Unknown"}</p>
          <p className="mt-1 text-sm text-slate-400">
            via {unified.layer.replace(/_/g, " ")} · accuracy: {unified.accuracy}
          </p>
          {unified.coordinates && unified.layer !== "gps" && (
            <p className="text-xs text-slate-500">
              {unified.coordinates.lat.toFixed(5)}, {unified.coordinates.lng.toFixed(5)}
            </p>
          )}
          {unified.layer === "gps" && unified.coordinates && (
            <p className="text-xs text-slate-500">
              📍 GPS active — {unified.room === "outdoor_nearby" ? "Near home" : unified.room === "outdoor_away" ? "Away from home" : "Locating..."}
            </p>
          )}
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <div className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
          <LocationTracker />
        </div>
        <div className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
          <LocationLog />
        </div>
      </div>
      <div className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
        <FallDetectionVideo />
      </div>
    </DashboardShell>
  );
};

export default LocationMap;
