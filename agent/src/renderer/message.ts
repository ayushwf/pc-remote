/** Window that shows a text message sent from the phone. */
import { byId, formatTime } from './dom.ts';

const api = window.pcRemoteMessage;
const ok = byId<HTMLButtonElement>('ok');

ok.addEventListener('click', () => api.close());
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' || event.key === 'Enter') api.close();
});

void api.getInfo().then((info) => {
  if (!info) return;
  // textContent: the message is shown as plain text, never interpreted as HTML.
  byId('text').textContent = info.text;
  byId('time').textContent = `Received at ${formatTime(info.receivedAt)}`;
  ok.focus();
});
