import { useEffect, useState } from "react";
import { Brain, RefreshCw, AlertCircle } from "lucide-react";
import { getSyncStatus } from "@/lib/mlApi";

interface SyncStatus {
  last_sync_at: string | null;
  pending_rows: number;
  next_sync_at: string | null;
}

interface HealthMLStatusProps {
  userId: string;
  confidence?: "baseline" | "personalized";
}

const HealthMLStatus = ({ userId, confidence = "baseline" }: HealthMLStatusProps) => {
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [mlOnline, setMlOnline] = useState(true);

  useEffect(() => {
    const fetch = async () => {
      try {
        const data = await getSyncStatus(userId);
        setSyncStatus(data);
        setMlOnline(true);
      } catch {
        setMlOnline(false);
      }
    };
    fetch();
    const interval = setInterval(fetch, 30000);
    return () => clearInterval(interval);
  }, [userId]);

  return (
    <div className="flex items-center gap-3 rounded-2xl border border-white/10 bg-slate-900/70 px-3 py-2">
      <div className="flex items-center gap-1.5">
        <Brain className={`h-4 w-4 ${mlOnline ? "text-cyan-300" : "text-slate-500"}`} />
        <span className={`text-xs font-semibold ${confidence === "personalized" ? "text-cyan-200" : "text-amber-200"}`}>
          {confidence === "personalized" ? "Personalized" : "Baseline"} Model
        </span>
      </div>

      <div className="h-3 w-px bg-white/15" />

      {mlOnline ? (
        <div className="flex items-center gap-1.5">
          <RefreshCw className="h-3 w-3 text-slate-400" />
          <span className="text-xs text-slate-400">
            {syncStatus?.pending_rows != null
              ? `${syncStatus.pending_rows} pending`
              : "Syncing..."}
          </span>
        </div>
      ) : (
        <div className="flex items-center gap-1.5">
          <AlertCircle className="h-3 w-3 text-amber-400" />
          <span className="text-xs text-amber-300">ML offline</span>
        </div>
      )}

      {syncStatus?.last_sync_at && (
        <>
          <div className="h-3 w-px bg-white/15" />
          <span className="text-xs text-slate-500">
            Last sync: {new Date(syncStatus.last_sync_at).toLocaleDateString()}
          </span>
        </>
      )}
    </div>
  );
};

export default HealthMLStatus;
