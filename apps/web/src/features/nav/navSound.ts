/**
 * Short chimes before spoken alerts, like a navigation app: one tone for "heads up",
 * two rising for arrival. Web Audio only plays after a tap on iOS, so `unlockAudio` is
 * called from the first touch on the navigation screen.
 */
let ctx: AudioContext | null = null;

function context(): AudioContext | null {
  try {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    ctx ??= new Ctor();
    return ctx;
  } catch {
    return null;
  }
}

export function unlockAudio() {
  const c = context();
  if (c && c.state === 'suspended') void c.resume().catch(() => undefined);
}

export type ChimeKind = 'alert' | 'arrive' | 'warn';

const NOTES: Record<ChimeKind, number[]> = {
  alert: [880],
  arrive: [660, 990],
  warn: [520, 520],
};

export function chime(kind: ChimeKind = 'alert') {
  const c = context();
  if (!c || c.state !== 'running') return;
  NOTES[kind].forEach((freq, i) => {
    const t = c.currentTime + i * 0.18;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.35, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    osc.connect(gain).connect(c.destination);
    osc.start(t);
    osc.stop(t + 0.25);
  });
}
