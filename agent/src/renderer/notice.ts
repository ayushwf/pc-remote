/** The 10-second on-screen notice shown before shutdown, restart or log off. */
import { LogOut, Power, RotateCcw } from 'lucide';
import type { NoticeInfo, PowerAction } from '../contract.ts';
import { applyTheme, byId, icon, svg } from './dom.ts';

const ICONS = { shutdown: Power, restart: RotateCcw, log_off: LogOut } as const;

const api = window.pcRemoteNotice;

const VERBS: Record<PowerAction, { title: string; now: string; done: string }> = {
  shutdown: { title: 'Shutting down in', now: 'Shut down now', done: 'Shutting down…' },
  restart: { title: 'Restarting in', now: 'Restart now', done: 'Restarting…' },
  log_off: { title: 'Logging off in', now: 'Log off now', done: 'Logging off…' },
};

function start(info: NoticeInfo): void {
  applyTheme(info.theme);
  const verbs = VERBS[info.action];
  // Countdown ring around the action's icon.
  const value = svg('circle', { class: 'ring-value', cx: '37', cy: '37', r: '33', pathLength: '100', 'stroke-dasharray': '100', 'stroke-dashoffset': '0' });
  byId('ring').append(
    svg('svg', { class: 'ring', viewBox: '0 0 74 74', 'aria-hidden': 'true' }, svg('circle', { class: 'ring-track', cx: '37', cy: '37', r: '33' }), value),
    icon(ICONS[info.action], 28),
  );
  const title = byId('title');
  const count = byId('count');
  const now = byId<HTMLButtonElement>('now');
  const cancel = byId<HTMLButtonElement>('cancel');
  byId('dry-run').hidden = !info.dryRun;
  now.textContent = verbs.now;
  let responded = false;
  const respond = (proceed: boolean) => {
    if (responded) return;
    responded = true;
    now.disabled = true;
    cancel.disabled = true;
    api.respond(proceed);
  };
  const tick = () => {
    const remaining = Math.max(0, info.deadline - Date.now());
    value.setAttribute('stroke-dashoffset', String(100 - (remaining / (info.seconds * 1000)) * 100));
    const left = Math.ceil(remaining / 1000);
    if (left === 0) {
      title.textContent = verbs.done;
      return;
    }
    title.textContent = `${verbs.title} `;
    count.textContent = String(left);
    title.append(count, ' s');
  };
  tick();
  setInterval(tick, 250);
  cancel.addEventListener('click', () => respond(false));
  now.addEventListener('click', () => respond(true));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') respond(false);
  });
  cancel.focus();
}

void api.getInfo().then((info) => {
  if (info) start(info);
});
