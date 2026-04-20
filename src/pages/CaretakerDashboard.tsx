import { useEffect, useState, useCallback, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import {
  MapPin, HeartPulse, AlertTriangle, MessageSquare,
  TrendingUp, FileText, CheckCircle2, Stethoscope, Download,
  Brain, Activity, Users, Pill, ShieldAlert,
} from "lucide-react";
import DashboardShell from "@/components/DashboardShell";
import MedicationTracker from "@/components/MedicationTracker";
import AlertPanel from "@/components/AlertPanel";
import { getCaretakerDashboard, acknowledgeAlert, EXPRESS_BASE, HEALTH_ML_BASE } from "@/lib/mlApi";

interface VitalRow { metric: string; value: number; unit: string; recorded_at: string; }
interface AlertRow { id: number; type: string; severity: string; value: number; created_at: string; }
interface CheckinRow { prompt: string; response: string | null; trigger_type: string; created_at: string; }
interface RiskScore { score: number; contributing_factors: string[]; high_risk: boolean; }
interface LocationRow { layer: string; room: string | null; accuracy: string; recorded_at: string; }

interface DashboardData {
  vitals: VitalRow[];
  alerts: AlertRow[];
  checkins: CheckinRow[];
  risk: { risk_predictions: Record<string, RiskScore> | null } | null;
  location: LocationRow | null;
}

const RISK_LABELS: Record<string, string> = {
  hypertension_risk: "Hypertension",
  cardiac_arrhythmia_risk: "Arrhythmia",
  hypoglycemia_risk: "Hypoglycemia",
  fall_risk: "Fall Risk",
  sleep_disorder_risk: "Sleep Disorder",
};

const severityColor = (s: string) => {
  if (s === "critical") return "border-red-300/40 bg-red-500/20 text-red-100";
  if (s === "high") return "border-red-300/30 bg-red-500/15 text-red-200";
  if (s === "medium") return "border-amber-300/30 bg-amber-500/15 text-amber-200";
  return "border-slate-600 bg-slate-800/50 text-slate-300";
};

const riskColor = (score: number) => {
  if (score >= 0.75) return "bg-red-500/20 text-red-200";
  if (score >= 0.5) return "bg-amber-500/20 text-amber-200";
  return "bg-cyan-500/20 text-cyan-200";
};

const CaretakerDashboard = () => {
  const navigate = useNavigate();
  const userId = localStorage.getItem("authUserId") || "";
  const userRole = localStorage.getItem("authUserRole") || "caretaker";
  const [elderId, setElderId] = useState<string>(localStorage.getItem("linkedElderId") || "");
  const [elderName, setElderName] = useState<string>("Elder");
  const [elders, setElders] = useState<{id: string, name: string}[]>([]);

  const [data, setData] = useState<DashboardData | null>(null);
  const [criticalBanner, setCriticalBanner] = useState<AlertRow | null>(null);
  const [clinicalNote, setClinicalNote] = useState("");
  const [notesSaved, setNotesSaved] = useState(false);
  const [news2, setNews2] = useState<any>(null);
  const [isolation, setIsolation] = useState<any>(null);
  const [cognitiveMetrics, setCognitiveMetrics] = useState<any[]>([]);
  const alertSoundRef = useRef<HTMLAudioElement | null>(null);
  const [ws, setWs] = useState<WebSocket | null>(null);

  // WebSocket connection for real-time alerts
  useEffect(() => {
    if (!elderId) return;
    const authToken = localStorage.getItem("authToken");
    if (!authToken) return;

    const EXPRESS_BASE = import.meta.env.VITE_EXPRESS_BASE || "http://localhost:3001";
    const wsUrl = EXPRESS_BASE.replace("http://", "ws://").replace("https://", "wss://");
    const socket = new WebSocket(`${wsUrl}/ws?token=${authToken}`);

    socket.onopen = () => console.log("WebSocket connected");
    socket.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "anomaly_alert" && msg.alert) {
          // Update alerts state immediately
          setData((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              alerts: [msg.alert, ...(prev.alerts || [])].slice(0, 10),
            };
          });
          // Show critical banner
          if (msg.alert.severity === "critical" || msg.alert.severity === "high") {
            setCriticalBanner(msg.alert);
          }
        } else if (msg.type === "checkin") {
          // Update check-in responses
          setData((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              checkins: [msg.checkin, ...(prev.checkins || [])].slice(0, 5),
            };
          });
        }
      } catch (e) {
        console.error("WebSocket message parse error:", e);
      }
    };
    socket.onerror = (err) => console.error("WebSocket error:", err);
    socket.onclose = () => console.log("WebSocket disconnected");

    setWs(socket);

    return () => {
      socket.close();
    };
  }, [elderId]);

  // Fetch linked elder on mount if not already set
  useEffect(() => {
    if (userRole === "elder") { navigate("/dashboard"); return; }
    if (userId) {
      const EXPRESS_BASE = import.meta.env.VITE_EXPRESS_BASE || "http://localhost:3001";
      fetch(`${EXPRESS_BASE}/api/caretaker/elders`, {
        headers: { "x-user-id": userId, "Authorization": "Bearer " + localStorage.getItem("authToken") },
      })
        .then(r => r.json())
        .then(d => {
          if (d.elders?.length > 0) {
            const allElders = d.elders.map((e: {id: number, name: string}) => ({ id: String(e.id), name: e.name }));
            setElders(allElders);
            if (!elderId) {
              const first = allElders[0];
              setElderId(first.id);
              setElderName(first.name);
              localStorage.setItem("linkedElderId", first.id);
            } else {
              const current = allElders.find((e: {id: string}) => e.id === elderId);
              if (current) setElderName(current.name);
            }
          }
        })
        .catch(() => {});
    }
  }, [userId, userRole, elderId, navigate]);

  const load = useCallback(async () => {
    if (!elderId) return;
    try {
      const d = await getCaretakerDashboard(elderId, userId);
      setData(d);
      const critical = d.alerts?.find((a: AlertRow) => a.severity === "critical" || a.severity === "high");
      if (critical) {
        setCriticalBanner(critical);
        // Play alert sound
        if (!alertSoundRef.current) {
          alertSoundRef.current = new Audio("data:audio/wav;base64,UklGRnoGAABXQVZFZm10IBAAAA...");
        }
        alertSoundRef.current?.play().catch(() => {});
      }
    } catch { /* silent */ }

    // Load Phase 2 data in parallel
    try {
      const [news2Res, isolationRes, cogRes] = await Promise.allSettled([
        fetch(`${EXPRESS_BASE}/api/health/news2/${elderId}`).then(r => r.json()),
        fetch(`${EXPRESS_BASE}/api/health/isolation/${elderId}`).then(r => r.json()),
        fetch(`${EXPRESS_BASE}/api/health/cognitive/${elderId}`).then(r => r.json()),
      ]);
      if (news2Res.status === "fulfilled") setNews2(news2Res.value);
      if (isolationRes.status === "fulfilled") setIsolation(isolationRes.value);
      if (cogRes.status === "fulfilled") setCognitiveMetrics(cogRes.value.metrics || []);
    } catch { /* silent */ }
  }, [elderId, userId]);

  useEffect(() => {
    if (!elderId) return;
    load();
    const interval = setInterval(load, 10000);
    return () => clearInterval(interval);
  }, [load, elderId]);

  const ack = async (alertId: number) => {
    await acknowledgeAlert(alertId, elderId);
    setCriticalBanner(null);
    load();
  };

  const downloadPDF = () => {
    // Simple text-based PDF via print dialog
    window.print();
  };

  const saveNote = async () => {
    if (!clinicalNote.trim()) return;
    const EXPRESS_BASE = import.meta.env.VITE_EXPRESS_BASE || "http://localhost:3001";
    await fetch(`${EXPRESS_BASE}/api/clinical-notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + localStorage.getItem("authToken") },
      body: JSON.stringify({ elder_user_id: elderId, note: clinicalNote }),
    });
    setClinicalNote("");
    setNotesSaved(true);
    setTimeout(() => setNotesSaved(false), 3000);
  };

  return (
    <DashboardShell>
      {!elderId && (
        <div className="rounded-3xl border border-amber-300/30 bg-amber-500/10 p-5 text-amber-200 text-sm">
          Loading linked elder... If this persists, make sure you are logged in as a caretaker account.
        </div>
      )}
      {/* Critical alert banner */}
      <AnimatePresence>
        {criticalBanner && (
          <motion.div
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="fixed inset-x-0 top-0 z-50 flex items-center justify-between gap-4 border-b border-red-400/40 bg-red-900/90 px-6 py-4 backdrop-blur-xl"
          >
            <div className="flex items-center gap-3">
              <AlertTriangle className="h-5 w-5 text-red-300 animate-pulse" />
              <span className="font-semibold text-red-100">
                {criticalBanner.severity.toUpperCase()} ALERT: {criticalBanner.type.replace(/_/g, " ")} — value: {criticalBanner.value}
              </span>
            </div>
            <button
              onClick={() => ack(criticalBanner.id)}
              className="rounded-lg border border-red-300/40 bg-red-500/20 px-4 py-1.5 text-sm font-semibold text-red-100"
            >
              Acknowledge
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Header */}
      <div className="rounded-3xl border border-white/10 bg-gradient-to-r from-slate-900/90 via-slate-900/70 to-blue-900/50 p-5">
        <p className="text-xs uppercase tracking-[0.18em] text-amber-200">Caretaker View</p>
        <h1 className="mt-1 text-2xl font-semibold text-slate-100">
          {elderName}'s Health Monitoring Dashboard
        </h1>
        <p className="mt-1 text-slate-300">Real-time overview — refreshes every 10 seconds</p>
      </div>

      {/* Elder tabs — shown when monitoring multiple elders */}
      {elders.length > 1 && (
        <div className="flex gap-2 flex-wrap">
          {elders.map(e => (
            <button
              key={e.id}
              onClick={() => { setElderId(e.id); setElderName(e.name); localStorage.setItem("linkedElderId", e.id); }}
              className={`rounded-xl border px-4 py-2 text-sm font-semibold transition-all ${
                elderId === e.id
                  ? "border-cyan-300/40 bg-cyan-500/15 text-cyan-100"
                  : "border-white/10 bg-slate-800/50 text-slate-300 hover:border-white/20"
              }`}
            >
              {e.name}
            </button>
          ))}
        </div>
      )}

      {/* Elder tabs */}
      {elders.length > 1 && (
        <div className="flex flex-wrap gap-2">
          {elders.map((elder) => (
            <button
              key={elder.id}
              onClick={() => {
                setElderId(elder.id);
                setElderName(elder.name);
                localStorage.setItem("linkedElderId", elder.id);
              }}
              className={`rounded-xl border px-4 py-2 text-sm font-semibold transition-all ${
                elderId === elder.id
                  ? "border-cyan-300/40 bg-cyan-500/15 text-cyan-100"
                  : "border-white/10 bg-slate-800/50 text-slate-300 hover:border-white/20 hover:bg-slate-700/50"
              }`}
            >
              {elder.name}
            </button>
          ))}
        </div>
      )}

      {/* Alert Monitor Panel */}
      {elderId && (
        <article className="rounded-3xl border border-amber-300/20 bg-slate-900/80 p-5">
          <AlertPanel elderId={elderId} elderName={elderName} />
        </article>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        {/* Current Location */}
        <article className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
          <div className="mb-3 flex items-center gap-2">
            <MapPin className="h-4 w-4 text-cyan-300" />
            <h2 className="text-lg font-semibold text-slate-100">Current Location</h2>
          </div>
          {data?.location ? (
            <div>
              <p className="text-2xl font-bold text-cyan-100">
                {data.location.layer === "gps"
                  ? (data.location.room === "outdoor_nearby" ? "Near Home (Outdoors)" : data.location.room === "outdoor_away" ? "Away from Home" : "Outdoors")
                  : (data.location.room ?? "Unknown")}
              </p>
              <p className="mt-1 text-sm text-slate-400">
                via {data.location.layer.replace(/_/g, " ")} · {data.location.accuracy}
              </p>
              <p className="text-xs text-slate-500">{new Date(data.location.recorded_at).toLocaleTimeString()}</p>
            </div>
          ) : (
            <p className="text-slate-400">Locating...</p>
          )}
        </article>

        {/* Active Alerts */}
        <article className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
          <div className="mb-3 flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-300" />
            <h2 className="text-lg font-semibold text-slate-100">Active Alerts</h2>
          </div>
          {data?.alerts?.length ? (
            <div className="space-y-2">
              {data.alerts.map((a) => (
                <div key={a.id} className={`flex items-center justify-between rounded-xl border p-3 ${severityColor(a.severity)}`}>
                  <div>
                    <p className="text-sm font-semibold">{a.type.replace(/_/g, " ")}</p>
                    <p className="text-xs opacity-70">value: {a.value} · {new Date(a.created_at).toLocaleTimeString()}</p>
                  </div>
                  <button
                    onClick={() => ack(a.id)}
                    className="rounded-lg border border-white/20 bg-white/10 px-2 py-1 text-xs font-semibold"
                  >
                    Ack
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex items-center gap-2 text-emerald-300">
              <CheckCircle2 className="h-4 w-4" />
              <span className="text-sm">No active alerts</span>
            </div>
          )}
        </article>

        {/* Latest Vitals */}
        <article className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
          <div className="mb-3 flex items-center gap-2">
            <HeartPulse className="h-4 w-4 text-red-300" />
            <h2 className="text-lg font-semibold text-slate-100">Latest Vitals</h2>
          </div>
          {data?.vitals?.length ? (
            <div className="grid grid-cols-2 gap-2">
              {Object.entries(
                data.vitals.reduce((acc: Record<string, VitalRow>, v) => {
                  if (!acc[v.metric]) acc[v.metric] = v;
                  return acc;
                }, {})
              ).map(([metric, v]) => (
                <div key={metric} className="rounded-xl border border-white/10 bg-slate-800/50 p-3">
                  <p className="text-xs text-slate-400 capitalize">{metric.replace(/_/g, " ")}</p>
                  <p className="text-lg font-bold text-slate-100">{v.value} <span className="text-xs text-slate-400">{v.unit}</span></p>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-slate-400 text-sm">No vitals recorded yet</p>
          )}
        </article>

        {/* Risk Predictions */}
        <article className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
          <div className="mb-3 flex items-center gap-2">
            <TrendingUp className="h-4 w-4 text-purple-300" />
            <h2 className="text-lg font-semibold text-slate-100">Risk Predictions</h2>
          </div>
          {data?.risk?.risk_predictions ? (
            <div className="space-y-2">
              {Object.entries(data.risk.risk_predictions).map(([key, r]) => (
                <div key={key} className="flex items-center justify-between">
                  <span className="text-sm text-slate-300">{RISK_LABELS[key] ?? key}</span>
                  <div className="flex items-center gap-2">
                    <div className="h-2 w-24 rounded-full bg-slate-700 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all ${r.score >= 0.75 ? "bg-red-400" : r.score >= 0.5 ? "bg-amber-400" : "bg-cyan-400"}`}
                        style={{ width: `${Math.round(r.score * 100)}%` }}
                      />
                    </div>
                    <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${riskColor(r.score)}`}>
                      {Math.round(r.score * 100)}%
                    </span>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-slate-400 text-sm">Insufficient data for predictions</p>
          )}
        </article>
      </div>

      {/* Check-in Responses */}
      <article className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
        <div className="mb-3 flex items-center gap-2">
          <MessageSquare className="h-4 w-4 text-cyan-300" />
          <h2 className="text-lg font-semibold text-slate-100">Recent Check-in Responses</h2>
        </div>
        {data?.checkins?.length ? (
          <div className="space-y-2">
            {data.checkins.map((c, i) => (
              <div key={i} className="rounded-xl border border-white/10 bg-slate-800/50 p-3">
                <p className="text-sm text-slate-300 italic">"{c.prompt}"</p>
                <p className="mt-1 text-sm font-semibold text-slate-100">
                  {c.response ?? <span className="text-amber-300">No response</span>}
                </p>
                <p className="text-xs text-slate-500">{new Date(c.created_at).toLocaleString()} · {c.trigger_type}</p>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-slate-400 text-sm">No check-ins yet</p>
        )}
      </article>

      {/* Weekly Report */}
      <article className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-slate-300" />
            <h2 className="text-lg font-semibold text-slate-100">Weekly Report</h2>
          </div>
          <button
            onClick={downloadPDF}
            className="flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-white/10"
          >
            <Download className="h-3.5 w-3.5" />
            Download PDF
          </button>
        </div>
        <p className="text-sm text-slate-400">
          Weekly reports are generated automatically every Monday at 08:00 when no critical alerts are active.
          They include vitals trends, anomaly counts, check-in compliance, and risk score changes.
        </p>
      </article>

      {/* NEWS2 Early Warning Score */}
      {news2 && (
        <article className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
          <div className="mb-3 flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-amber-300" />
            <h2 className="text-lg font-semibold text-slate-100">NEWS2 Early Warning Score</h2>
            <span className="ml-auto text-xs text-slate-400">Clinical deterioration indicator</span>
          </div>
          <div className="flex items-center gap-6">
            <div className={`flex h-20 w-20 items-center justify-center rounded-full border-4 text-3xl font-black ${
              news2.score >= 7 ? "border-red-400 text-red-300" :
              news2.score >= 5 ? "border-amber-400 text-amber-300" :
              news2.score >= 1 ? "border-cyan-400 text-cyan-300" :
              "border-emerald-400 text-emerald-300"
            }`}>
              {news2.score ?? "—"}
            </div>
            <div className="flex-1">
              <p className={`text-lg font-semibold ${
                news2.alert_level === "high" ? "text-red-300" :
                news2.alert_level === "medium" ? "text-amber-300" :
                "text-emerald-300"
              }`}>
                {news2.alert_level === "high" ? "High Risk — Escalate" :
                 news2.alert_level === "medium" ? "Medium Risk — Monitor" :
                 news2.alert_level === "low" ? "Low Risk" : "Normal"}
              </p>
              <div className="mt-2 grid grid-cols-3 gap-1">
                {Object.entries(news2.sub_scores || {}).map(([key, val]) => (
                  <div key={key} className="rounded-lg bg-slate-800/50 px-2 py-1 text-center">
                    <p className="text-xs text-slate-400 capitalize">{key.replace(/_/g, " ")}</p>
                    <p className="text-sm font-bold text-slate-100">{String(val)}</p>
                  </div>
                ))}
              </div>
              {news2.missing_vitals?.length > 0 && (
                <p className="mt-1 text-xs text-amber-400">Missing: {news2.missing_vitals.join(", ")}</p>
              )}
            </div>
          </div>
        </article>
      )}

      {/* Social Isolation Score */}
      {isolation && (
        <article className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
          <div className="mb-3 flex items-center gap-2">
            <Users className="h-4 w-4 text-blue-300" />
            <h2 className="text-lg font-semibold text-slate-100">Social Isolation Score</h2>
          </div>
          <div className="flex items-center gap-4">
            <div className={`flex h-16 w-16 items-center justify-center rounded-full border-4 text-2xl font-black ${
              isolation.score >= 71 ? "border-red-400 text-red-300" :
              isolation.score >= 41 ? "border-amber-400 text-amber-300" :
              "border-emerald-400 text-emerald-300"
            }`}>
              {isolation.score}
            </div>
            <div>
              <p className={`font-semibold ${isolation.score >= 71 ? "text-red-300" : isolation.score >= 41 ? "text-amber-300" : "text-emerald-300"}`}>
                {isolation.score >= 71 ? "High isolation — check in" : isolation.score >= 41 ? "Moderate isolation" : "Socially active"}
              </p>
              <p className="text-xs text-slate-400">
                Check-in compliance: {Math.round((isolation.checkin_compliance || 0) * 100)}% ·
                Rooms visited: {isolation.room_diversity || 0}
              </p>
            </div>
          </div>
        </article>
      )}

      {/* Cognitive Trend */}
      {cognitiveMetrics.length > 0 && (
        <article className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
          <div className="mb-3 flex items-center gap-2">
            <Brain className="h-4 w-4 text-purple-300" />
            <h2 className="text-lg font-semibold text-slate-100">Cognitive Trend</h2>
            <span className="ml-auto text-xs text-slate-400">Based on check-in response patterns</span>
          </div>
          <div className="grid grid-cols-3 gap-3">
            {[
              { label: "Avg Response Time", value: `${Math.round(cognitiveMetrics.slice(-7).reduce((a, m) => a + (m.response_latency_ms || 0), 0) / Math.max(1, cognitiveMetrics.slice(-7).length) / 1000)}s`, icon: "⏱" },
              { label: "Avg Word Count", value: Math.round(cognitiveMetrics.slice(-7).reduce((a, m) => a + (m.word_count || 0), 0) / Math.max(1, cognitiveMetrics.slice(-7).length)), icon: "💬" },
              { label: "Avg Sentiment", value: (cognitiveMetrics.slice(-7).reduce((a, m) => a + (m.sentiment_score || 0), 0) / Math.max(1, cognitiveMetrics.slice(-7).length)).toFixed(2), icon: "😊" },
            ].map(item => (
              <div key={item.label} className="rounded-xl border border-white/10 bg-slate-800/50 p-3 text-center">
                <p className="text-xl">{item.icon}</p>
                <p className="text-lg font-bold text-slate-100">{item.value}</p>
                <p className="text-xs text-slate-400">{item.label}</p>
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-slate-500">Last 7 check-in responses · {cognitiveMetrics.length} total recorded</p>
        </article>
      )}

      {/* Medication Tracker */}
      <article className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
        <MedicationTracker />
      </article>

      {/* Clinical Notes (doctor only) */}
      {userRole === "doctor" && (
        <article className="rounded-3xl border border-white/10 bg-slate-900/80 p-5">
          <div className="mb-3 flex items-center gap-2">
            <Stethoscope className="h-4 w-4 text-purple-300" />
            <h2 className="text-lg font-semibold text-slate-100">Clinical Notes</h2>
          </div>
          <textarea
            value={clinicalNote}
            onChange={(e) => setClinicalNote(e.target.value)}
            placeholder="Add a clinical note or observation..."
            rows={3}
            className="w-full rounded-xl border border-white/15 bg-slate-800 p-3 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-cyan-400/50 resize-none"
          />
          <div className="mt-2 flex items-center gap-3">
            <button
              onClick={saveNote}
              className="rounded-lg bg-cyan-500/20 px-4 py-2 text-sm font-semibold text-cyan-100 hover:bg-cyan-500/30"
            >
              Save Note
            </button>
            {notesSaved && <span className="text-xs text-emerald-300">✓ Saved</span>}
          </div>
        </article>
      )}
    </DashboardShell>
  );
};

export default CaretakerDashboard;
