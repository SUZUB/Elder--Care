import { useCallback, useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  AlertTriangle, Activity, Pill, Phone, Zap,
  CheckCircle2, Volume2, VolumeX, Moon, Settings2,
  ChevronRight, RotateCcw, Play,
} from "lucide-react";
import { EXPRESS_BASE } from "@/lib/mlApi";

// ── Types ─────────────────────────────────────────────────────────────────

type AlertType = "fall" | "medication" | "sos" | "inactivity" | "location_anomaly" | "gait_fall_risk" | "bp_elevated" | "heart_rate_spike" | "heart_rate_drop" | "spo2_low";
type AlertStatus = "idle" | "active" | "escalated" | "resolved";

interface AlertEvent {
  id?: number;
  alert_type: AlertType;
  severity: string;
  detail?: string;
  status: string;
  triggered_at: string;
}

interface AlertChannel {
  type: AlertType;
  label: string;
  icon: React.ReactNode;
  color: string;
  bgColor: string;
  borderColor: string;
}

interface AlertPanelProps {
  elderId: string;
  elderName: string;
}

// ── Sound Engine (Web Audio API — no audio files) ─────────────────────────

function createSoundEngine() {
  let ctx: AudioContext | null = null;
  let volume = 0.7;

  const getCtx = () => {
    if (!ctx) ctx = new AudioContext();
    return ctx;
  };

  const playTone = (freq: number, type: OscillatorType, duration: number, startTime: number, gainVal: number) => {
    const c = getCtx();
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.connect(gain);
    gain.connect(c.destination);
    osc.type = type;
    osc.frequency.setValueAtTime(freq, startTime);
    gain.gain.setValueAtTime(gainVal * volume, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);
    osc.start(startTime);
    osc.stop(startTime + duration);
  };

  return {
    setVolume: (v: number) => { volume = v / 100; },
    fall: () => {
      const c = getCtx(); const t = c.currentTime;
      playTone(880, "square", 0.15, t, 0.8);
      playTone(660, "square", 0.15, t + 0.15, 0.8);
      playTone(440, "square", 0.2, t + 0.3, 0.9);
      playTone(220, "square", 0.3, t + 0.5, 1.0);
    },
    medication: () => {
      const c = getCtx(); const t = c.currentTime;
      [523, 659, 784].forEach((f, i) => playTone(f, "sine", 0.3, t + i * 0.25, 0.5));
    },
    sos: () => {
      const c = getCtx(); const t = c.currentTime;
      for (let i = 0; i < 5; i++) playTone(1200, "square", 0.1, t + i * 0.15, 0.9);
    },
    inactivity: () => {
      const c = getCtx(); const t = c.currentTime;
      [0, 0.6, 1.2].forEach(offset => playTone(220, "triangle", 0.4, t + offset, 0.4));
    },
    escalation: () => {
      const c = getCtx(); const t = c.currentTime;
      const osc = c.createOscillator(); const gain = c.createGain();
      osc.connect(gain); gain.connect(c.destination);
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(800, t);
      osc.frequency.linearRampToValueAtTime(200, t + 1.5);
      gain.gain.setValueAtTime(volume * 0.7, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 1.5);
      osc.start(t); osc.stop(t + 1.5);
    },
    resolved: () => {
      const c = getCtx(); const t = c.currentTime;
      [523, 659, 784, 1047].forEach((f, i) => playTone(f, "sine", 0.25, t + i * 0.15, 0.4));
    },
  };
}

const sound = createSoundEngine();

// ── Channel config ────────────────────────────────────────────────────────

const CHANNELS: AlertChannel[] = [
  { type: "fall", label: "Fall Detection", icon: <Activity className="h-4 w-4" />, color: "text-red-300", bgColor: "bg-red-500/15", borderColor: "border-red-300/30" },
  { type: "medication", label: "Medication", icon: <Pill className="h-4 w-4" />, color: "text-purple-300", bgColor: "bg-purple-500/15", borderColor: "border-purple-300/30" },
  { type: "sos", label: "Emergency SOS", icon: <Phone className="h-4 w-4" />, color: "text-red-400", bgColor: "bg-red-600/20", borderColor: "border-red-400/40" },
  { type: "inactivity", label: "Inactivity / Location", icon: <Zap className="h-4 w-4" />, color: "text-amber-300", bgColor: "bg-amber-500/15", borderColor: "border-amber-300/30" },
];

const ALERT_TYPE_TO_CHANNEL: Record<string, AlertType> = {
  fall: "fall", gait_fall_risk: "fall",
  medication: "medication",
  sos: "sos",
  inactivity_prolonged: "inactivity", location_anomaly: "inactivity",
  bp_elevated: "inactivity", heart_rate_spike: "inactivity",
  heart_rate_drop: "inactivity", spo2_low: "inactivity",
};

// ── Main Component ────────────────────────────────────────────────────────

const AlertPanel = ({ elderId, elderName }: AlertPanelProps) => {
  const [channelStatus, setChannelStatus] = useState<Record<AlertType, AlertStatus>>({
    fall: "idle", medication: "idle", sos: "idle", inactivity: "idle",
    location_anomaly: "idle", gait_fall_risk: "idle",
    bp_elevated: "idle", heart_rate_spike: "idle", heart_rate_drop: "idle", spo2_low: "idle",
  });
  const [activeAlert, setActiveAlert] = useState<AlertEvent | null>(null);
  const [countdown, setCountdown] = useState(30);
  const [countdownMax, setCountdownMax] = useState(30);
  const [log, setLog] = useState<AlertEvent[]>([]);
  const [metrics, setMetrics] = useState({ total: 0, self_resolved: 0, escalated: 0, active: 0 });
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [escalationSoundEnabled, setEscalationSoundEnabled] = useState(true);
  const [nightMode, setNightMode] = useState(false);
  const [volume, setVolume] = useState(80);
  const [showSettings, setShowSettings] = useState(false);
  const [channelsEnabled, setChannelsEnabled] = useState<Record<string, boolean>>({
    fall: true, medication: true, sos: true, inactivity: true,
  });
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  // Load settings and events
  const loadData = useCallback(async () => {
    try {
      const [evRes, settingsRes] = await Promise.all([
        fetch(`${EXPRESS_BASE}/api/alerts/events/${elderId}`),
        fetch(`${EXPRESS_BASE}/api/alerts/settings/${elderId}`),
      ]);
      if (evRes.ok) {
        const evData = await evRes.json();
        setLog(evData.events || []);
        setMetrics(evData.metrics || { total: 0, self_resolved: 0, escalated: 0, active: 0 });
      }
      if (settingsRes.ok) {
        const s = await settingsRes.json();
        setCountdownMax(s.escalation_timeout_sec || 30);
        setNightMode(!!s.night_mode_enabled);
        setVolume(s.day_volume || 80);
        setChannelsEnabled(typeof s.channels_enabled === "string" ? JSON.parse(s.channels_enabled) : (s.channels_enabled || {}));
      }
    } catch { /* silent */ }
  }, [elderId]);

  useEffect(() => { loadData(); }, [loadData]);

  // WebSocket for real-time alerts
  useEffect(() => {
    const token = localStorage.getItem("authToken");
    if (!token || !elderId) return;
    const ws = new WebSocket(`ws://localhost:3001/ws?token=${token}`);
    wsRef.current = ws;
    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === "alert_event" && String(msg.event?.user_id || elderId) === elderId) {
          triggerAlert(msg.event);
        }
        if (msg.type === "alert_resolved") {
          setChannelStatus(prev => {
            const next = { ...prev };
            // Reset all channels that were active
            Object.keys(next).forEach(k => { if (next[k as AlertType] === "active") next[k as AlertType] = "idle"; });
            return next;
          });
        }
      } catch { /* ignore */ }
    };
    ws.onerror = () => {};
    return () => ws.close();
  }, [elderId]);

  // Countdown timer
  useEffect(() => {
    if (!activeAlert) return;
    setCountdown(countdownMax);
    countdownRef.current = setInterval(() => {
      setCountdown(prev => {
        if (prev <= 1) {
          clearInterval(countdownRef.current!);
          handleEscalate();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(countdownRef.current!);
  }, [activeAlert, countdownMax]);

  const triggerAlert = (event: AlertEvent) => {
    const channel = ALERT_TYPE_TO_CHANNEL[event.alert_type] || "inactivity";
    if (!channelsEnabled[channel]) return;

    setChannelStatus(prev => ({ ...prev, [channel]: "active" }));
    setActiveAlert(event);
    setLog(prev => [event, ...prev].slice(0, 50));
    setMetrics(prev => ({ ...prev, total: prev.total + 1, active: prev.active + 1 }));

    if (soundEnabled) {
      sound.setVolume(nightMode ? Math.min(volume, 30) : volume);
      const soundFn = channel === "fall" ? sound.fall :
                      channel === "medication" ? sound.medication :
                      channel === "sos" ? sound.sos : sound.inactivity;
      soundFn();
    }
  };

  const handleResolve = async () => {
    if (!activeAlert) return;
    clearInterval(countdownRef.current!);
    const channel = ALERT_TYPE_TO_CHANNEL[activeAlert.alert_type] || "inactivity";
    setChannelStatus(prev => ({ ...prev, [channel]: "resolved" }));
    setActiveAlert(null);
    setMetrics(prev => ({ ...prev, self_resolved: prev.self_resolved + 1, active: Math.max(0, prev.active - 1) }));
    if (soundEnabled) sound.resolved();

    if (activeAlert.id) {
      await fetch(`${EXPRESS_BASE}/api/alerts/events/${activeAlert.id}/resolve`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ response: "I'm OK", user_id: elderId }),
      }).catch(() => {});
    }
    setTimeout(() => setChannelStatus(prev => ({ ...prev, [channel]: "idle" })), 3000);
    loadData();
  };

  const handleEscalate = async () => {
    if (!activeAlert) return;
    clearInterval(countdownRef.current!);
    const channel = ALERT_TYPE_TO_CHANNEL[activeAlert.alert_type] || "inactivity";
    setChannelStatus(prev => ({ ...prev, [channel]: "escalated" }));
    setActiveAlert(null);
    setMetrics(prev => ({ ...prev, escalated: prev.escalated + 1, active: Math.max(0, prev.active - 1) }));
    if (escalationSoundEnabled) sound.escalation();

    if (activeAlert.id) {
      await fetch(`${EXPRESS_BASE}/api/alerts/events/${activeAlert.id}/escalate`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user_id: elderId, elder_name: elderName, alert_type: activeAlert.alert_type }),
      }).catch(() => {});
    }
    loadData();
  };

  const handleReset = () => {
    clearInterval(countdownRef.current!);
    setActiveAlert(null);
    setChannelStatus({ fall: "idle", medication: "idle", sos: "idle", inactivity: "idle", location_anomaly: "idle", gait_fall_risk: "idle", bp_elevated: "idle", heart_rate_spike: "idle", heart_rate_drop: "idle", spo2_low: "idle" });
    setLog([]);
    setMetrics({ total: 0, self_resolved: 0, escalated: 0, active: 0 });
  };

  // Simulate alert (for testing)
  const simulate = async (type: AlertType) => {
    const res = await fetch(`${EXPRESS_BASE}/api/alerts/events`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: elderId, alert_type: type, severity: type === "sos" ? "critical" : "high", detail: `Simulated ${type} alert` }),
    });
    if (res.ok) {
      const data = await res.json();
      triggerAlert({ id: data.id, alert_type: type, severity: type === "sos" ? "critical" : "high", detail: `Simulated ${type} alert`, status: "active", triggered_at: new Date().toISOString() });
    }
  };

  const statusDot = (status: AlertStatus) => {
    if (status === "active") return <span className="h-2.5 w-2.5 rounded-full bg-red-400 animate-ping absolute" />;
    if (status === "escalated") return <span className="h-2.5 w-2.5 rounded-full bg-orange-400" />;
    if (status === "resolved") return <span className="h-2.5 w-2.5 rounded-full bg-emerald-400" />;
    return <span className="h-2.5 w-2.5 rounded-full bg-emerald-400/60" />;
  };

  const escalationSteps = ["Detect", "Sound Alert", "Await Response", "SMS / Call"];
  const currentStep = activeAlert ? 2 : 0;

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 text-amber-300" />
          <h3 className="text-lg font-semibold text-slate-100">Alert Monitor — {elderName}</h3>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => setSoundEnabled(!soundEnabled)} className={`rounded-lg border px-2 py-1 text-xs ${soundEnabled ? "border-cyan-300/30 bg-cyan-500/15 text-cyan-200" : "border-white/10 bg-slate-800 text-slate-400"}`}>
            {soundEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
          </button>
          <button onClick={() => setNightMode(!nightMode)} className={`rounded-lg border px-2 py-1 text-xs ${nightMode ? "border-blue-300/30 bg-blue-500/15 text-blue-200" : "border-white/10 bg-slate-800 text-slate-400"}`}>
            <Moon className="h-3.5 w-3.5" />
          </button>
          <button onClick={() => setShowSettings(!showSettings)} className="rounded-lg border border-white/10 bg-slate-800 px-2 py-1 text-slate-400">
            <Settings2 className="h-3.5 w-3.5" />
          </button>
          <button onClick={handleReset} className="rounded-lg border border-white/10 bg-slate-800 px-2 py-1 text-slate-400">
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Metrics */}
      <div className="grid grid-cols-3 gap-2">
        {[
          { label: "Alerts Today", value: metrics.total, color: "text-slate-100" },
          { label: "Self-Resolved", value: metrics.self_resolved, color: "text-emerald-300" },
          { label: "Escalated", value: metrics.escalated, color: "text-red-300" },
        ].map(m => (
          <div key={m.label} className="rounded-xl border border-white/10 bg-slate-800/50 p-3 text-center">
            <p className={`text-2xl font-black ${m.color}`}>{m.value}</p>
            <p className="text-xs text-slate-400">{m.label}</p>
          </div>
        ))}
      </div>

      {/* Alert channels */}
      <div className="grid grid-cols-2 gap-2">
        {CHANNELS.map(ch => {
          const status = channelStatus[ch.type];
          const isActive = status === "active";
          const isEscalated = status === "escalated";
          return (
            <div key={ch.type} className={`relative flex items-center gap-3 rounded-2xl border p-3 transition-all ${
              isActive ? `${ch.borderColor} ${ch.bgColor} shadow-lg` :
              isEscalated ? "border-orange-400/40 bg-orange-500/15" :
              "border-white/10 bg-slate-800/40"
            }`}>
              <div className="relative flex h-8 w-8 items-center justify-center rounded-full bg-slate-700/50">
                {statusDot(status)}
                <span className={ch.color}>{ch.icon}</span>
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-100">{ch.label}</p>
                <p className={`text-xs ${isActive ? ch.color : isEscalated ? "text-orange-300" : "text-slate-500"}`}>
                  {isActive ? "⚠ ALERT ACTIVE" : isEscalated ? "📞 ESCALATED" : status === "resolved" ? "✓ Resolved" : "● Monitoring"}
                </p>
              </div>
            </div>
          );
        })}
      </div>

      {/* Active alert banner + countdown */}
      <AnimatePresence>
        {activeAlert && (
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
            className="rounded-2xl border border-red-400/40 bg-red-900/30 p-4"
          >
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 text-red-300 animate-pulse" />
                <span className="font-bold text-red-100 uppercase tracking-wide">
                  {activeAlert.alert_type.replace(/_/g, " ")}
                </span>
              </div>
              <div className={`flex h-12 w-12 items-center justify-center rounded-full border-4 text-xl font-black ${
                countdown <= 10 ? "border-red-400 text-red-300" : "border-amber-400 text-amber-300"
              }`}>
                {countdown}
              </div>
            </div>
            {activeAlert.detail && <p className="mb-3 text-sm text-slate-300">{activeAlert.detail}</p>}

            {/* Escalation bar */}
            <div className="mb-4 flex items-center gap-1">
              {escalationSteps.map((step, i) => (
                <div key={step} className="flex items-center gap-1">
                  <div className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                    i < currentStep ? "bg-emerald-500/30 text-emerald-300" :
                    i === currentStep ? "bg-amber-500/30 text-amber-300" :
                    "bg-slate-700/50 text-slate-500"
                  }`}>{step}</div>
                  {i < escalationSteps.length - 1 && <ChevronRight className="h-3 w-3 text-slate-600" />}
                </div>
              ))}
            </div>

            <div className="flex gap-2">
              <button onClick={handleResolve} className="flex-1 rounded-xl border border-emerald-300/30 bg-emerald-500/20 py-2.5 text-sm font-bold text-emerald-100">
                ✓ I'm OK
              </button>
              <button onClick={handleEscalate} className="flex-1 rounded-xl border border-red-300/30 bg-red-500/20 py-2.5 text-sm font-bold text-red-100">
                🚨 Emergency
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Settings panel */}
      <AnimatePresence>
        {showSettings && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden rounded-2xl border border-white/10 bg-slate-800/50 p-4 space-y-3">
            <p className="text-sm font-semibold text-slate-200">Alert Settings</p>
            <div className="flex items-center justify-between">
              <span className="text-xs text-slate-400">Volume</span>
              <input type="range" min={0} max={100} value={volume} onChange={e => { setVolume(Number(e.target.value)); sound.setVolume(Number(e.target.value)); }}
                className="w-32 accent-cyan-400" />
              <span className="text-xs text-slate-300 w-8">{volume}%</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-xs text-slate-400">Response window</span>
              <input type="range" min={10} max={120} step={5} value={countdownMax} onChange={e => setCountdownMax(Number(e.target.value))}
                className="w-32 accent-cyan-400" />
              <span className="text-xs text-slate-300 w-8">{countdownMax}s</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-xs text-slate-400">Escalation sound</span>
              <button onClick={() => setEscalationSoundEnabled(!escalationSoundEnabled)}
                className={`rounded-full px-3 py-1 text-xs font-semibold ${escalationSoundEnabled ? "bg-cyan-500/20 text-cyan-200" : "bg-slate-700 text-slate-400"}`}>
                {escalationSoundEnabled ? "On" : "Off"}
              </button>
            </div>
            <div>
              <p className="mb-1 text-xs text-slate-400">Active channels</p>
              <div className="flex flex-wrap gap-2">
                {Object.entries(channelsEnabled).map(([ch, enabled]) => (
                  <button key={ch} onClick={() => setChannelsEnabled(prev => ({ ...prev, [ch]: !prev[ch] }))}
                    className={`rounded-full px-2 py-0.5 text-xs font-semibold capitalize ${enabled ? "bg-cyan-500/20 text-cyan-200" : "bg-slate-700 text-slate-500"}`}>
                    {ch}
                  </button>
                ))}
              </div>
            </div>
            <button onClick={async () => {
              await fetch(`${EXPRESS_BASE}/api/alerts/settings/${elderId}`, {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ escalation_timeout_sec: countdownMax, night_mode_enabled: nightMode ? 1 : 0, day_volume: volume, channels_enabled: channelsEnabled }),
              });
              setShowSettings(false);
            }} className="w-full rounded-xl bg-cyan-500/20 py-2 text-sm font-semibold text-cyan-100">
              Save Settings
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Simulate panel */}
      <div className="rounded-2xl border border-white/10 bg-slate-800/30 p-3">
        <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">Simulate Alert</p>
        <div className="grid grid-cols-2 gap-2">
          {CHANNELS.map(ch => (
            <button key={ch.type} onClick={() => simulate(ch.type)}
              className={`flex items-center gap-2 rounded-xl border ${ch.borderColor} ${ch.bgColor} px-3 py-2 text-xs font-semibold ${ch.color}`}>
              <Play className="h-3 w-3" /> {ch.label}
            </button>
          ))}
        </div>
      </div>

      {/* Alert log */}
      <div className="space-y-1.5">
        <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">Alert Log</p>
        {log.length === 0 && <p className="text-xs text-slate-500">No alerts yet today.</p>}
        {log.slice(0, 10).map((ev, i) => (
          <div key={ev.id || i} className={`flex items-center gap-3 rounded-xl border p-2.5 text-xs ${
            ev.status === "escalated" ? "border-red-300/20 bg-red-500/10" :
            ev.status === "resolved" ? "border-emerald-300/20 bg-emerald-500/10" :
            "border-white/10 bg-slate-800/40"
          }`}>
            <span className={`text-base ${ev.status === "escalated" ? "text-red-400" : ev.status === "resolved" ? "text-emerald-400" : "text-amber-400"}`}>
              {ev.status === "escalated" ? "🔴" : ev.status === "resolved" ? "🟢" : "🟡"}
            </span>
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-slate-200 capitalize">{ev.alert_type.replace(/_/g, " ")}</p>
              {ev.detail && <p className="text-slate-400 truncate">{ev.detail}</p>}
            </div>
            <span className="text-slate-500 shrink-0">
              {new Date(ev.triggered_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};

export default AlertPanel;
