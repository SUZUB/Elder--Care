import { useEffect, useState } from "react";
import { Pill, Plus, Check, X, AlertTriangle, Trash2 } from "lucide-react";
import { EXPRESS_BASE } from "@/lib/mlApi";

interface Medication {
  id: number;
  medication_name: string;
  dose_mg: number | null;
  frequency: string | null;
  times_of_day: string[];
  active: number;
}

interface MedLog {
  id: number;
  medication_id: number;
  medication_name: string;
  scheduled_at: string;
  confirmed_at: string | null;
  status: "pending" | "taken" | "missed";
}

const MedicationTracker = () => {
  const userId = localStorage.getItem("authUserId") || "1";
  const [medications, setMedications] = useState<Medication[]>([]);
  const [todayLogs, setTodayLogs] = useState<MedLog[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState("");
  const [dose, setDose] = useState("");
  const [times, setTimes] = useState("08:00");
  const [loading, setLoading] = useState(false);

  const load = async () => {
    try {
      const res = await fetch(`${EXPRESS_BASE}/api/medications/${userId}`);
      const data = await res.json();
      setMedications(data.medications || []);
      setTodayLogs(data.today_logs || []);
    } catch { /* silent */ }
  };

  useEffect(() => { load(); }, [userId]);

  const addMed = async () => {
    if (!name.trim()) return;
    setLoading(true);
    try {
      await fetch(`${EXPRESS_BASE}/api/medications`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_id: userId,
          medication_name: name,
          dose_mg: dose ? parseFloat(dose) : null,
          times_of_day: times.split(",").map(t => t.trim()),
        }),
      });
      setName(""); setDose(""); setTimes("08:00"); setShowAdd(false);
      load();
    } finally { setLoading(false); }
  };

  const confirmDose = async (medId: number) => {
    await fetch(`${EXPRESS_BASE}/api/medications/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: userId, medication_id: medId, scheduled_at: new Date().toISOString() }),
    });
    load();
  };

  const deleteMed = async (medId: number) => {
    await fetch(`${EXPRESS_BASE}/api/medications/${medId}`, { method: "DELETE" });
    load();
  };

  const takenToday = todayLogs.filter(l => l.status === "taken").length;
  const missedToday = todayLogs.filter(l => l.status === "missed").length;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Pill className="h-4 w-4 text-purple-300" />
          <h3 className="text-lg font-semibold text-slate-100">Medications</h3>
        </div>
        <button
          onClick={() => setShowAdd(!showAdd)}
          className="flex items-center gap-1.5 rounded-lg border border-cyan-300/30 bg-cyan-500/15 px-3 py-1.5 text-xs font-semibold text-cyan-100"
        >
          <Plus className="h-3.5 w-3.5" /> Add
        </button>
      </div>

      {/* Today summary */}
      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-xl border border-emerald-300/20 bg-emerald-500/10 p-3 text-center">
          <p className="text-2xl font-bold text-emerald-300">{takenToday}</p>
          <p className="text-xs text-slate-400">Taken today</p>
        </div>
        <div className={`rounded-xl border p-3 text-center ${missedToday > 0 ? "border-red-300/30 bg-red-500/15" : "border-white/10 bg-slate-800/50"}`}>
          <p className={`text-2xl font-bold ${missedToday > 0 ? "text-red-300" : "text-slate-400"}`}>{missedToday}</p>
          <p className="text-xs text-slate-400">Missed today</p>
        </div>
      </div>

      {/* Add form */}
      {showAdd && (
        <div className="rounded-2xl border border-white/10 bg-slate-800/50 p-4 space-y-3">
          <input
            value={name} onChange={e => setName(e.target.value)}
            placeholder="Medication name (e.g. Metformin)"
            className="w-full rounded-xl border border-white/15 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-cyan-400/50"
          />
          <div className="grid grid-cols-2 gap-2">
            <input
              value={dose} onChange={e => setDose(e.target.value)}
              placeholder="Dose (mg)"
              type="number"
              className="rounded-xl border border-white/15 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none"
            />
            <input
              value={times} onChange={e => setTimes(e.target.value)}
              placeholder="Times (08:00, 20:00)"
              className="rounded-xl border border-white/15 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none"
            />
          </div>
          <p className="text-xs text-slate-500">Separate multiple times with commas</p>
          <div className="flex gap-2">
            <button onClick={addMed} disabled={loading} className="rounded-lg bg-cyan-500/20 px-4 py-2 text-sm font-semibold text-cyan-100 disabled:opacity-50">
              Save
            </button>
            <button onClick={() => setShowAdd(false)} className="rounded-lg border border-white/15 px-4 py-2 text-sm text-slate-300">
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Medication list */}
      <div className="space-y-2">
        {medications.length === 0 && (
          <p className="text-sm text-slate-400">No medications added yet.</p>
        )}
        {medications.map(med => {
          const log = todayLogs.find(l => l.medication_id === med.id);
          return (
            <div key={med.id} className="flex items-center justify-between rounded-xl border border-white/10 bg-slate-800/50 p-3">
              <div>
                <p className="text-sm font-semibold text-slate-100">{med.medication_name}</p>
                <p className="text-xs text-slate-400">
                  {med.dose_mg ? `${med.dose_mg}mg · ` : ""}{(med.times_of_day || []).join(", ")}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {log?.status === "taken" ? (
                  <span className="flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-xs text-emerald-300">
                    <Check className="h-3 w-3" /> Taken
                  </span>
                ) : log?.status === "missed" ? (
                  <span className="flex items-center gap-1 rounded-full bg-red-500/20 px-2 py-0.5 text-xs text-red-300">
                    <AlertTriangle className="h-3 w-3" /> Missed
                  </span>
                ) : (
                  <button
                    onClick={() => confirmDose(med.id)}
                    className="rounded-lg border border-emerald-300/30 bg-emerald-500/15 px-2 py-1 text-xs font-semibold text-emerald-100"
                  >
                    Mark taken
                  </button>
                )}
                <button onClick={() => deleteMed(med.id)} className="text-slate-500 hover:text-red-400">
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default MedicationTracker;
