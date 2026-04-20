import DashboardShell from "@/components/DashboardShell";
import DeviceConnector from "@/components/DeviceConnector";
import { healthDataCollector } from "@/lib/healthDataCollector";
import { useState } from "react";

const DATA_TYPES = ["heart_rate", "blood_pressure_systolic", "blood_pressure_diastolic", "spo2", "steps", "sleep_minutes", "respiratory_rate", "temperature"];
const DATA_SOURCES = ["google_fit", "healthkit", "ble", "gps", "ip_geolocation", "voice_analysis", "gait_analysis"];

const DashboardSettings = () => {
  const [consent, setConsent] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem("guardian_consent") || "{}"); } catch { return {}; }
  });

  const toggleConsent = (key: string, allowed: boolean) => {
    const next = { ...consent, [key]: allowed };
    setConsent(next);
    localStorage.setItem("guardian_consent", JSON.stringify(next));
    // Revoke from collector if it's a metric
    if (DATA_TYPES.includes(key)) {
      healthDataCollector.setConsent(key, allowed);
      if (!allowed) {
        const userId = localStorage.getItem("authUserId") || "1";
        healthDataCollector.deleteByType(userId, key);
      }
    }
    // Voice analysis consent stored separately
    if (key === "voice_analysis") {
      localStorage.setItem("voice_analysis_consent", allowed ? "true" : "false");
    }
  };

  return (
    <DashboardShell>
      <div className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
        <h2 className="text-xl font-semibold text-slate-100">Settings</h2>
        <p className="mt-2 text-slate-300">Configure caregiver preferences, alert channels, and dashboard defaults.</p>
      </div>

      <div className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
        <DeviceConnector />
      </div>

      <div className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
        <h3 className="mb-4 text-lg font-semibold text-slate-100">Data Collection Consent</h3>
        <div className="space-y-4">
          <div>
            <p className="mb-2 text-sm font-semibold text-slate-300">Health Metrics</p>
            <div className="grid grid-cols-2 gap-2">
              {DATA_TYPES.map((type) => (
                <label key={type} className="flex items-center gap-2 rounded-xl border border-white/10 bg-slate-800/50 p-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={consent[type] !== false}
                    onChange={(e) => toggleConsent(type, e.target.checked)}
                    className="accent-cyan-400"
                  />
                  <span className="text-sm text-slate-200 capitalize">{type.replace(/_/g, " ")}</span>
                </label>
              ))}
            </div>
          </div>
          <div>
            <p className="mb-2 text-sm font-semibold text-slate-300">Data Sources</p>
            <div className="grid grid-cols-2 gap-2">
              {DATA_SOURCES.map((src) => (
                <label key={src} className="flex items-center gap-2 rounded-xl border border-white/10 bg-slate-800/50 p-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={consent[src] !== false}
                    onChange={(e) => toggleConsent(src, e.target.checked)}
                    className="accent-cyan-400"
                  />
                  <span className="text-sm text-slate-200 capitalize">{src.replace(/_/g, " ")}</span>
                </label>
              ))}
            </div>
          </div>
        </div>
      </div>
    </DashboardShell>
  );
};

export default DashboardSettings;
