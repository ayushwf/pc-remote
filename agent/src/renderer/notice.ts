/** The 10-second on-screen notice shown before shutdown, restart or log off. */
import type { NoticeInfo, PowerAction } from '../contract.ts';
import { byId } from './dom.ts';

const api = window.pcRemoteNotice;

const VERBS: Record<PowerAction, { title: string; now: string; done: string }> = {
  shutdown: { title: 'Shutting down in', now: 'Shut down now', done: 'Shutting down…' },
  restart: { title: 'Restarting in', now: 'Restart now', done: 'Restarting…' },
  log_off: { title: 'Logging off in', now: 'Log off now', done: 'Logging off…' },
};

function start(info: NoticeInfo): void {
  const verbs = VERBS[info.action];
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
    const left = Math.max(0, Math.ceil((info.deadline - Date.now()) / 1000));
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
