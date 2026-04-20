import { useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { MessageCircleHeart, X, Mic, MicOff } from "lucide-react";
import { checkinEngine, type CheckinTrigger } from "@/lib/checkinEngine";
import { ASSISTANT_ACTION_EVENT } from "@/lib/assistantActions";
import { analyzeVoice } from "@/lib/healthDataCollector";
import { EXPRESS_BASE } from "@/lib/mlApi";

interface CheckinOverlayProps {
  userId: string;
}

const TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

const CheckinOverlay = ({ userId }: CheckinOverlayProps) => {
  const [trigger, setTrigger] = useState<CheckinTrigger | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [promptTime, setPromptTime] = useState<number>(0);
  const [isRecording, setIsRecording] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const voiceOptIn = localStorage.getItem("voice_analysis_consent") === "true";

  useEffect(() => {
    checkinEngine.evaluateTriggers(userId, (t) => {
      setTrigger(t);
      setDismissed(false);
      setPromptTime(Date.now());
      // Auto-start voice recording if opted in
      if (voiceOptIn) startVoiceRecording();
    });
    return () => checkinEngine.stop();
  }, [userId]);

  // Auto-escalate after 5 min with no response
  useEffect(() => {
    if (!trigger || dismissed) return;
    const timer = setTimeout(() => setDismissed(true), TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [trigger, dismissed]);

  const startVoiceRecording = async () => {
    if (!navigator.mediaDevices?.getUserMedia) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      audioChunksRef.current = [];
      recorder.ondataavailable = (e) => audioChunksRef.current.push(e.data);
      recorder.start();
      mediaRecorderRef.current = recorder;
      setIsRecording(true);
      // Stop after 20 seconds max
      setTimeout(() => stopVoiceRecording(), 20000);
    } catch { /* permission denied or not supported */ }
  };

  const stopVoiceRecording = () => {
    if (!mediaRecorderRef.current) return;
    mediaRecorderRef.current.stop();
    mediaRecorderRef.current.stream.getTracks().forEach(t => t.stop());
    setIsRecording(false);
    mediaRecorderRef.current.onstop = async () => {
      const blob = new Blob(audioChunksRef.current, { type: "audio/webm" });
      if (blob.size > 1000) {
        await analyzeVoice(blob, userId);
      }
    };
  };

  const respond = async (response: string) => {
    if (!trigger) return;
    stopVoiceRecording();

    const latencyMs = Date.now() - promptTime;
    const words = response.trim().split(/\s+/).filter(Boolean);
    const wordCount = words.length;
    const uniqueWords = new Set(words.map(w => w.toLowerCase())).size;
    const lexicalDiversity = wordCount > 0 ? uniqueWords / wordCount : 0;

    // Simple sentiment: positive words = +1, negative = -1
    const positiveWords = ["okay", "good", "fine", "great", "well", "better", "yes"];
    const negativeWords = ["bad", "pain", "hurt", "sick", "tired", "no", "help", "dizzy"];
    let sentiment = 0;
    for (const w of words) {
      if (positiveWords.includes(w.toLowerCase())) sentiment += 0.2;
      if (negativeWords.includes(w.toLowerCase())) sentiment -= 0.2;
    }
    sentiment = Math.max(-1, Math.min(1, sentiment));

    // Save check-in response
    const saveRes = await checkinEngine.submitResponse(userId, trigger.question, response, trigger.trigger_type);

    // Save cognitive metrics
    fetch(`${EXPRESS_BASE}/api/health/checkin-metrics`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_id: userId,
        response_latency_ms: latencyMs,
        word_count: wordCount,
        sentiment_score: parseFloat(sentiment.toFixed(3)),
        lexical_diversity: parseFloat(lexicalDiversity.toFixed(3)),
      }),
    }).catch(() => {});

    // Inject into CompanionChat as AI message
    window.dispatchEvent(
      new CustomEvent(ASSISTANT_ACTION_EVENT, {
        detail: { type: "checkin_response", prompt: trigger.question, response },
      })
    );
    setDismissed(true);
  };

  const show = trigger && !dismissed;

  return (
    <AnimatePresence>
      {show && (
        <motion.div
          initial={{ opacity: 0, y: 40, scale: 0.95 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 40, scale: 0.95 }}
          transition={{ type: "spring", stiffness: 260, damping: 22 }}
          className="fixed bottom-6 right-6 z-50 w-80 rounded-3xl border border-cyan-300/30 bg-slate-900/95 p-5 shadow-[0_0_40px_rgba(34,211,238,0.18)] backdrop-blur-xl"
        >
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <MessageCircleHeart className="h-5 w-5 text-cyan-300" />
              <span className="text-sm font-semibold text-slate-100">Check-in</span>
              {isRecording && (
                <span className="flex items-center gap-1 text-xs text-red-300">
                  <Mic className="h-3 w-3 animate-pulse" /> Recording
                </span>
              )}
            </div>
            <button
              onClick={() => { stopVoiceRecording(); setDismissed(true); }}
              className="inline-flex h-7 w-7 items-center justify-center rounded-full border border-white/15 bg-white/5 text-slate-400 hover:text-slate-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <p className="mb-4 text-base text-slate-200 leading-relaxed">{trigger!.question}</p>

          <div className="flex flex-col gap-2">
            <button
              onClick={() => respond("I'm okay")}
              className="rounded-xl border border-emerald-300/30 bg-emerald-500/15 px-4 py-2.5 text-sm font-semibold text-emerald-100 hover:bg-emerald-500/25 transition-colors"
            >
              I'm okay ✓
            </button>
            <button
              onClick={() => respond("Need help")}
              className="rounded-xl border border-amber-300/30 bg-amber-500/15 px-4 py-2.5 text-sm font-semibold text-amber-100 hover:bg-amber-500/25 transition-colors"
            >
              Need help
            </button>
            <button
              onClick={() => respond("Call caretaker")}
              className="rounded-xl border border-red-300/30 bg-red-500/15 px-4 py-2.5 text-sm font-semibold text-red-100 hover:bg-red-500/25 transition-colors"
            >
              Call caretaker 🚨
            </button>
          </div>

          {voiceOptIn && (
            <p className="mt-2 text-center text-xs text-slate-500">
              {isRecording ? "Voice analysis active" : "Voice analysis enabled"}
            </p>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
};

export default CheckinOverlay;
