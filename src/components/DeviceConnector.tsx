import { useState } from "react";
import { Bluetooth, Wifi, Smartphone, CheckCircle2, XCircle, Loader2 } from "lucide-react";
import { healthDataCollector } from "@/lib/healthDataCollector";

type ConnectionStatus = "idle" | "connecting" | "connected" | "error";

const DeviceConnector = () => {
  const [bleStatus, setBleStatus] = useState<ConnectionStatus>("idle");
  const [bleDeviceName, setBleDeviceName] = useState<string | null>(null);
  const [googleFitStatus, setGoogleFitStatus] = useState<ConnectionStatus>("idle");

  const connectBLE = async () => {
    setBleStatus("connecting");
    try {
      const device = await healthDataCollector.connectBLEDevice();
      if (device) {
        setBleDeviceName(device.name ?? "Unknown Device");
        setBleStatus("connected");
        const userId = localStorage.getItem("authUserId") || "1";
        await healthDataCollector.startBLEHeartRateStream(device, userId);
      } else {
        setBleStatus("error");
      }
    } catch {
      setBleStatus("error");
    }
  };

  const connectGoogleFit = () => {
    // Redirect to Google OAuth — in production this would use the backend OAuth flow
    setGoogleFitStatus("connecting");
    const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID || "";
    if (!clientId) {
      alert("Google Client ID not configured. Set VITE_GOOGLE_CLIENT_ID in .env");
      setGoogleFitStatus("error");
      return;
    }
    const redirectUri = encodeURIComponent(window.location.origin + "/oauth/google-fit");
    const scope = encodeURIComponent(
      "https://www.googleapis.com/auth/fitness.heart_rate.read https://www.googleapis.com/auth/fitness.activity.read"
    );
    window.location.href = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${clientId}&redirect_uri=${redirectUri}&response_type=code&scope=${scope}&access_type=offline`;
  };

  const statusIcon = (status: ConnectionStatus) => {
    if (status === "connecting") return <Loader2 className="h-4 w-4 animate-spin text-cyan-300" />;
    if (status === "connected") return <CheckCircle2 className="h-4 w-4 text-emerald-400" />;
    if (status === "error") return <XCircle className="h-4 w-4 text-red-400" />;
    return null;
  };

  const statusText = (status: ConnectionStatus) => {
    if (status === "connecting") return "Connecting...";
    if (status === "connected") return "Connected";
    if (status === "error") return "Failed — try again";
    return "Not connected";
  };

  return (
    <div className="space-y-4">
      <h3 className="text-lg font-semibold text-slate-100">Device Connections</h3>

      {/* BLE Smartwatch */}
      <div className="rounded-2xl border border-white/10 bg-slate-800/50 p-4">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Bluetooth className="h-4 w-4 text-cyan-300" />
            <span className="text-sm font-semibold text-slate-100">Bluetooth Smartwatch</span>
          </div>
          <div className="flex items-center gap-1.5">
            {statusIcon(bleStatus)}
            <span className={`text-xs ${bleStatus === "connected" ? "text-emerald-300" : bleStatus === "error" ? "text-red-300" : "text-slate-400"}`}>
              {statusText(bleStatus)}
            </span>
          </div>
        </div>
        {bleDeviceName && (
          <p className="mb-2 text-xs text-slate-400">Device: {bleDeviceName}</p>
        )}
        <p className="mb-3 text-xs text-slate-400">
          Connects to any smartwatch with standard Heart Rate (0x180D) or Blood Pressure (0x1810) BLE profiles.
        </p>
        <button
          onClick={connectBLE}
          disabled={bleStatus === "connecting" || bleStatus === "connected"}
          className="rounded-lg bg-cyan-500/20 px-4 py-2 text-sm font-semibold text-cyan-100 hover:bg-cyan-500/30 disabled:opacity-50 transition-colors"
        >
          {bleStatus === "connected" ? "Connected" : "Scan & Connect"}
        </button>
      </div>

      {/* Google Fit */}
      <div className="rounded-2xl border border-white/10 bg-slate-800/50 p-4">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Smartphone className="h-4 w-4 text-emerald-300" />
            <span className="text-sm font-semibold text-slate-100">Google Fit (Android)</span>
          </div>
          <div className="flex items-center gap-1.5">
            {statusIcon(googleFitStatus)}
            <span className={`text-xs ${googleFitStatus === "connected" ? "text-emerald-300" : googleFitStatus === "error" ? "text-red-300" : "text-slate-400"}`}>
              {statusText(googleFitStatus)}
            </span>
          </div>
        </div>
        <p className="mb-3 text-xs text-slate-400">
          Syncs heart rate, steps, SpO2, and sleep data from your Android phone or Wear OS watch every 15 minutes.
        </p>
        <button
          onClick={connectGoogleFit}
          disabled={googleFitStatus === "connecting"}
          className="rounded-lg bg-emerald-500/20 px-4 py-2 text-sm font-semibold text-emerald-100 hover:bg-emerald-500/30 disabled:opacity-50 transition-colors"
        >
          Connect with Google
        </button>
      </div>

      {/* Apple HealthKit */}
      <div className="rounded-2xl border border-white/10 bg-slate-800/50 p-4">
        <div className="mb-3 flex items-center gap-2">
          <Wifi className="h-4 w-4 text-slate-300" />
          <span className="text-sm font-semibold text-slate-100">Apple HealthKit (iOS)</span>
          <span className="rounded-full border border-slate-600 bg-slate-700/50 px-2 py-0.5 text-[10px] text-slate-400">iOS only</span>
        </div>
        <p className="text-xs text-slate-400">
          HealthKit integration requires the iOS companion app. Install the Guardian Companion app on your iPhone and grant health permissions there. Data syncs automatically in the background.
        </p>
      </div>
    </div>
  );
};

export default DeviceConnector;
