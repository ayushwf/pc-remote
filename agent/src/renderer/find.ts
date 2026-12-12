/** Find my PC: a loud two-tone alert with a big "Found it" button. */
import { MapPin } from 'lucide';
import type { FindInfo } from '../contract.ts';
import { applyTheme, byId, icon } from './dom.ts';

const api = window.pcRemoteFind;

/** Schedules the whole alert up front with Web Audio; returns a function that stops it. */
function startAlarm(seconds: number): () => void {
  let context: AudioContext;
  try {
    context = new AudioContext();
  } catch {
    return () => undefined;
  }
  const master = context.createGain();
  master.gain.value = 0.8;
  master.connect(context.destination);
  const begin = context.currentTime + 0.05;
  // Three quick beeps, then a short pause, every second (like a smoke alarm, but friendlier).
  for (let second = 0; second < seconds; second++) {
    for (let beep = 0; beep < 3; beep++) {
      const start = begin + second + beep * 0.2;
      const oscillator = context.createOscillator();
      const envelope = context.createGain();
      oscillator.type = 'square';
      oscillator.frequency.setValueAtTime(beep === 1 ? 1568 : 1175, start);
      envelope.gain.setValueAtTime(0.0001, start);
      envelope.gain.exponentialRampToValueAtTime(1, start + 0.012);
      envelope.gain.setValueAtTime(1, start + 0.13);
      envelope.gain.exponentialRampToValueAtTime(0.0001, start + 0.16);
      oscillator.connect(envelope).connect(master);
      oscillator.start(start);
      oscillator.stop(start + 0.17);
    }
  }
  void context.resume();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    void context.close();
  };
}

function start(info: FindInfo): void {
  applyTheme(info.theme);
  byId('core').append(icon(MapPin, 30));
  byId('dry-run').hidden = !info.dryRun;
  const stopAlarm = startAlarm(Math.max(1, Math.ceil((info.deadline - Date.now()) / 1000)));
  const button = byId<HTMLButtonElement>('found');
  const left = byId('left');
  let done = false;
  const found = () => {
    if (done) return;
    done = true;
    stopAlarm();
    button.disabled = true;
    button.textContent = 'Thanks!';
    api.found();
  };
  const tick = () => {
    const remaining = Math.max(0, Math.ceil((info.deadline - Date.now()) / 1000));
    left.textContent = remaining > 0 ? `The alert stops by itself in ${remaining} s.` : 'The alert has stopped.';
    if (remaining === 0) stopAlarm();
  };
  tick();
  setInterval(tick, 250);
  button.addEventListener('click', found);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') found();
  });
  button.focus();
}

void api.getInfo().then((info) => {
  if (info) start(info);
});
