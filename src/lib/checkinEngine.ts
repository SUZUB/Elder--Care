const EXPRESS_BASE = import.meta.env.VITE_EXPRESS_BASE || 'http://localhost:3001';

export interface CheckinTrigger {
  question: string;
  trigger_type: string;
}

export class CheckinEngine {
  private eventSource: EventSource | null = null;
  private onCheckin: ((trigger: CheckinTrigger) => void) | null = null;

  async evaluateTriggers(
    userId: string,
    onPrompt: (trigger: CheckinTrigger) => void
  ): Promise<void> {
    this.onCheckin = onPrompt;
    if (this.eventSource) this.eventSource.close();

    this.eventSource = new EventSource(`${EXPRESS_BASE}/api/checkin/stream/${userId}`);
    this.eventSource.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data) as CheckinTrigger;
        if (data.question) onPrompt(data);
      } catch { /* ignore malformed */ }
    };
    this.eventSource.onerror = () => {
      // Reconnect after 5s
      setTimeout(() => this.evaluateTriggers(userId, onPrompt), 5000);
    };
  }

  async submitResponse(userId: string, prompt: string, response: string, triggerType: string): Promise<void> {
    await fetch(`${EXPRESS_BASE}/api/health/checkin-response`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, prompt, response, trigger_type: triggerType }),
    });
  }

  async registerServiceWorker(): Promise<void> {
    if ('serviceWorker' in navigator) {
      try {
        await navigator.serviceWorker.register('/sw.js');
        if ('storage' in navigator && 'persist' in navigator.storage) {
          await navigator.storage.persist();
        }
      } catch (e) {
        console.warn('Service worker registration failed:', e);
      }
    }
  }

  async requestPushPermission(): Promise<boolean> {
    if (!('Notification' in window)) return false;
    const result = await Notification.requestPermission();
    return result === 'granted';
  }

  stop(): void {
    this.eventSource?.close();
    this.eventSource = null;
  }
}

export const checkinEngine = new CheckinEngine();
