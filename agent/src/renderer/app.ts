/** Main window: sign in, name the PC, pair with the phone, then status and settings. */
import type { AgentSnapshot, IpcResult, PairingInfo, UiSettings } from '../contract.ts';
import { byId, formatCountdown, formatTime, h } from './dom.ts';

const api = window.pcRemote;
const root = byId('app');

interface Screen {
  key: string;
  el: HTMLElement;
  update(snapshot: AgentSnapshot): void;
  dispose?(): void;
}

let snapshot: AgentSnapshot | null = null;
let settings: UiSettings | null = null;
let current: Screen | null = null;
let justPaired = false;

// ----- shared pieces -----------------------------------------------------------

function errorBox(): { el: HTMLElement; show(message: string | null): void } {
  const el = h('p', { class: 'error', attrs: { role: 'alert', hidden: true } });
  return {
    el,
    show(message) {
      el.textContent = message ?? '';
      el.hidden = !message;
    },
  };
}

async function run<T>(button: HTMLButtonElement, action: () => Promise<IpcResult<T>>, onError: (m: string) => void) {
  const label = button.textContent;
  button.disabled = true;
  button.classList.add('busy');
  try {
    const result = await action();
    if (!result.ok) onError(result.error);
    return result;
  } finally {
    button.disabled = false;
    button.classList.remove('busy');
    button.textContent = label;
  }
}

function brand(subtitle?: string): HTMLElement {
  return h(
    'header',
    { class: 'brand' },
    h('img', { class: 'brand-logo', attrs: { src: '../assets/icon.png', alt: '' } }),
    h('div', {}, h('h1', { text: 'PC Remote' }), subtitle ? h('p', { class: 'muted', text: subtitle }) : null),
  );
}

/** Banners that apply on every screen (dry-run etc.). */
function globalBanners(): { el: HTMLElement; update(s: AgentSnapshot): void } {
  const el = h('div', { class: 'banners' });
  return {
    el,
    update(s) {
      const items: HTMLElement[] = [];
      if (s.dryRun) {
        items.push(
          h(
            'div',
            { class: 'banner info' },
            h('strong', { text: 'Dry-run mode. ' }),
            'Commands from your phone are logged, never executed.',
            s.dryRunNote ? h('span', { class: 'small block', text: s.dryRunNote }) : null,
          ),
        );
      }
      if (s.insecureServer) {
        items.push(
          h('div', { class: 'banner warn', text: 'The server address uses http:// (not encrypted). Use https:// for servers on the internet.' }),
        );
      }
      if (s.phase === 'ready' && !s.credentialsPersisted) {
        items.push(
          h('div', {
            class: 'banner warn',
            text: 'No secure storage is available on this system, so you will need to sign in again after a restart.',
          }),
        );
      }
      el.replaceChildren(...items);
    },
  };
}

function statusPill(s: AgentSnapshot): HTMLElement {
  let label = 'Offline';
  let tone = 'offline';
  if (s.paused) {
    label = 'Paused';
    tone = 'paused';
  } else if (s.connection === 'online') {
    label = 'Online';
    tone = 'online';
  } else if (s.connection === 'connecting') {
    label = 'Connecting…';
    tone = 'connecting';
  }
  return h('span', { class: `pill ${tone}`, attrs: { title: s.connectionDetail ?? '' } }, h('span', { class: 'dot' }), label);
}

// ----- sign in / sign up -----------------------------------------------------------

function authScreen(): Screen {
  let mode: 'login' | 'signup' = 'login';
  const banners = globalBanners();
  const notice = h('div', { class: 'banner warn', attrs: { hidden: true } });
  const error = errorBox();
  const email = h('input', { attrs: { type: 'email', autocomplete: 'username', required: true, id: 'email' } });
  const password = h('input', { attrs: { type: 'password', autocomplete: 'current-password', required: true, id: 'password' } });
  const confirm = h('input', { attrs: { type: 'password', autocomplete: 'new-password', id: 'confirm' } });
  const confirmField = h('label', { class: 'field' }, h('span', { text: 'Confirm password' }), confirm);
  const submit = h('button', { class: 'btn primary wide', attrs: { type: 'submit' } });
  const loginTab = h('button', { class: 'tab', text: 'Sign in', attrs: { type: 'button' } });
  const signupTab = h('button', { class: 'tab', text: 'Create account', attrs: { type: 'button' } });
  const hint = h('p', { class: 'small muted' });

  const setMode = (next: 'login' | 'signup') => {
    mode = next;
    loginTab.classList.toggle('active', mode === 'login');
    signupTab.classList.toggle('active', mode === 'signup');
    confirmField.hidden = mode === 'login';
    confirm.required = mode === 'signup';
    password.autocomplete = mode === 'login' ? 'current-password' : 'new-password';
    submit.textContent = mode === 'login' ? 'Sign in' : 'Create account';
    hint.textContent = mode === 'signup' ? 'Use at least 8 characters for your password.' : '';
    error.show(null);
  };
  loginTab.addEventListener('click', () => setMode('login'));
  signupTab.addEventListener('click', () => setMode('signup'));

  const form = h(
    'form',
    {
      class: 'card form',
      on: {
        submit: (event) => {
          event.preventDefault();
          error.show(null);
          void run(
            submit,
            () =>
              api.authenticate({
                mode,
                email: email.value,
                password: password.value,
                ...(mode === 'signup' ? { confirmPassword: confirm.value } : {}),
              }),
            (message) => error.show(message),
          );
        },
      },
    },
    h('div', { class: 'tabs', attrs: { role: 'tablist' } }, loginTab, signupTab),
    h('label', { class: 'field' }, h('span', { text: 'Email' }), email),
    h('label', { class: 'field' }, h('span', { text: 'Password' }), password),
    confirmField,
    hint,
    error.el,
    submit,
  );

  // Server address (only changeable while signed out).
  const serverText = h('span', { class: 'mono' });
  const serverInput = h('input', { attrs: { type: 'url', 'aria-label': 'Server address' } });
  const serverError = errorBox();
  const serverSave = h('button', { class: 'btn primary small', text: 'Save', attrs: { type: 'submit' } });
  const serverEdit = h(
    'form',
    {
      class: 'server-edit',
      attrs: { hidden: true },
      on: {
        submit: (event) => {
          event.preventDefault();
          void run(serverSave, () => api.setServerUrl(serverInput.value), (m) => serverError.show(m)).then((result) => {
            if (result.ok) {
              serverEdit.hidden = true;
              serverView.hidden = false;
              serverError.show(null);
            }
          });
        },
      },
    },
    serverInput,
    serverSave,
    h('button', {
      class: 'btn ghost small',
      text: 'Cancel',
      attrs: { type: 'button' },
      on: {
        click: () => {
          serverEdit.hidden = true;
          serverView.hidden = false;
          serverError.show(null);
        },
      },
    }),
  );
  const serverView = h(
    'p',
    { class: 'small muted server-line' },
    'Server: ',
    serverText,
    ' ',
    h('button', {
      class: 'link',
      text: 'Change',
      attrs: { type: 'button' },
      on: {
        click: () => {
          serverInput.value = snapshot?.serverUrl ?? '';
          serverView.hidden = true;
          serverEdit.hidden = false;
          serverInput.focus();
        },
      },
    }),
  );

  const el = h(
    'main',
    { class: 'screen' },
    brand('Control this PC from your phone, from anywhere.'),
    banners.el,
    notice,
    form,
    h('div', { class: 'server' }, serverView, serverEdit, serverError.el),
  );
  setMode('login');
  setTimeout(() => email.focus(), 0);
  return {
    key: 'auth',
    el,
    update(s) {
      banners.update(s);
      notice.textContent = s.notice ?? '';
      notice.hidden = !s.notice;
      serverText.textContent = s.serverUrl;
    },
  };
}

// ----- name this PC -----------------------------------------------------------

function namingScreen(initial: AgentSnapshot): Screen {
  const banners = globalBanners();
  const error = errorBox();
  const name = h('input', { attrs: { type: 'text', maxlength: '64', required: true, id: 'device-name' } });
  name.value = initial.suggestedName;
  const submit = h('button', { class: 'btn primary wide', text: 'Continue', attrs: { type: 'submit' } });
  const account = h('span');
  const el = h(
    'main',
    { class: 'screen' },
    brand(),
    banners.el,
    h(
      'form',
      {
        class: 'card form',
        on: {
          submit: (event) => {
            event.preventDefault();
            void run(submit, () => api.register(name.value), (m) => error.show(m));
          },
        },
      },
      h('h2', { text: 'Name this PC' }),
      h('p', { class: 'muted', text: 'This is how the PC will appear on your phone. You can change it later.' }),
      h('label', { class: 'field' }, h('span', { text: 'PC name' }), name),
      error.el,
      submit,
    ),
    h(
      'p',
      { class: 'small muted center' },
      account,
      ' · ',
      h('button', {
        class: 'link',
        text: 'Use a different account',
        attrs: { type: 'button' },
        on: { click: () => void api.cancelAuthentication() },
      }),
    ),
  );
  setTimeout(() => name.select(), 0);
  return {
    key: 'naming',
    el,
    update(s) {
      banners.update(s);
      account.textContent = s.email ? `Signed in as ${s.email}` : '';
    },
  };
}

// ----- connect your phone ------------------------------------------------------

function connectScreen(): Screen {
  const banners = globalBanners();
  const error = errorBox();
  const qr = h('img', { class: 'qr', attrs: { alt: 'Pairing QR code', hidden: true } });
  const qrPlaceholder = h('div', { class: 'qr placeholder' }, h('span', { class: 'spinner' }));
  const code = h('p', { class: 'code', attrs: { 'aria-live': 'polite' } });
  const expiry = h('p', { class: 'small muted center' });
  const webUrl = h('span', { class: 'mono' });
  const email = h('strong');
  const status = h('div', { class: 'status-line' });
  const newCode = h('button', { class: 'btn secondary', text: 'New code', attrs: { type: 'button' } });
  let info: PairingInfo | null = null;
  let disposed = false;

  const tick = () => {
    if (!info) return;
    const left = Date.parse(info.expiresAt) - Date.now();
    if (left <= 0) {
      expiry.textContent = 'This code has expired. Get a new code.';
      code.classList.add('expired');
      qr.classList.add('expired');
    } else {
      expiry.textContent = `Code expires in ${formatCountdown(left)}`;
    }
  };
  const timer = setInterval(tick, 1000);

  const load = async () => {
    error.show(null);
    const result = await run(newCode, () => api.createPairingCode(), (m) => error.show(m));
    if (disposed || !result.ok) return;
    info = result.data;
    qr.src = info.qrDataUrl;
    qr.hidden = false;
    qrPlaceholder.hidden = true;
    qr.classList.remove('expired');
    code.classList.remove('expired');
    code.textContent = `${info.code.slice(0, 3)} ${info.code.slice(3)}`;
    webUrl.textContent = info.webUrl;
    tick();
  };
  newCode.addEventListener('click', () => void load());

  const el = h(
    'main',
    { class: 'screen' },
    brand(),
    banners.el,
    h(
      'section',
      { class: 'card' },
      h('h2', { text: 'Connect your phone' }),
      h(
        'ol',
        { class: 'steps' },
        h('li', {}, 'On your phone, open ', webUrl, ' and sign in as ', email, '.'),
        h('li', { text: 'Tap "Pair a PC", then scan this QR code or type the 6-digit code.' }),
      ),
      h('div', { class: 'qr-wrap' }, qrPlaceholder, qr),
      code,
      expiry,
      error.el,
      h('div', { class: 'row center' }, newCode),
      status,
    ),
    h(
      'p',
      { class: 'small muted center' },
      h('button', {
        class: 'link',
        text: 'Log out of this PC',
        attrs: { type: 'button' },
        on: { click: () => void api.signOut() },
      }),
    ),
  );
  void load();
  return {
    key: 'connect',
    el,
    update(s) {
      banners.update(s);
      email.textContent = s.email ?? 'your account';
      if (!info) webUrl.textContent = s.webUrl ?? 'the PC Remote web app';
      status.replaceChildren(statusPill(s), h('span', { class: 'small muted', text: s.deviceName ?? '' }));
    },
    dispose() {
      disposed = true;
      clearInterval(timer);
    },
  };
}

// ----- paired! -------------------------------------------------------------------

function pairedScreen(s: AgentSnapshot): Screen {
  const el = h(
    'main',
    { class: 'screen paired' },
    h('div', { class: 'check', attrs: { 'aria-hidden': 'true' }, text: '✓' }),
    h('h2', { text: 'Paired' }),
    h('p', { text: `You can now control ${s.deviceName ?? 'this PC'} from your phone.` }),
    h('p', { class: 'muted', text: 'PC Remote keeps running in the system tray.' }),
  );
  return { key: 'paired', el, update: () => undefined };
}

// ----- home (paired) ---------------------------------------------------------------

function toggle(label: string, description: string, onChange: (checked: boolean) => void) {
  const input = h('input', { attrs: { type: 'checkbox', role: 'switch' } });
  input.addEventListener('change', () => onChange(input.checked));
  const el = h(
    'label',
    { class: 'toggle' },
    h('span', { class: 'toggle-text' }, h('strong', { text: label }), h('span', { class: 'small muted', text: description })),
    input,
  );
  return { el, input };
}

function homeScreen(): Screen {
  const banners = globalBanners();
  const extraBanners = h('div', { class: 'banners' });
  const pill = h('div');
  const nameText = h('h2', { class: 'device-name' });
  const error = errorBox();

  // Rename
  const nameInput = h('input', { attrs: { type: 'text', maxlength: '64', 'aria-label': 'PC name' } });
  const renameSave = h('button', { class: 'btn primary small', text: 'Save', attrs: { type: 'submit' } });
  const renameForm = h(
    'form',
    {
      class: 'rename',
      attrs: { hidden: true },
      on: {
        submit: (event) => {
          event.preventDefault();
          void run(renameSave, () => api.rename(nameInput.value), (m) => error.show(m)).then((r) => {
            if (r.ok) {
              renameForm.hidden = true;
              nameRow.hidden = false;
              error.show(null);
            }
          });
        },
      },
    },
    nameInput,
    renameSave,
    h('button', {
      class: 'btn ghost small',
      text: 'Cancel',
      attrs: { type: 'button' },
      on: {
        click: () => {
          renameForm.hidden = true;
          nameRow.hidden = false;
        },
      },
    }),
  );
  const nameRow = h(
    'div',
    { class: 'row between' },
    nameText,
    h('button', {
      class: 'link',
      text: 'Rename',
      attrs: { type: 'button' },
      on: {
        click: () => {
          nameInput.value = snapshot?.deviceName ?? '';
          nameRow.hidden = true;
          renameForm.hidden = false;
          nameInput.focus();
        },
      },
    }),
  );
  const accountLine = h('p', { class: 'small muted' });
  const phoneLine = h('p', { class: 'small' });

  const pause = toggle('Pause remote control', 'Refuse all commands from your phone until you turn this off.', (checked) => {
    void api.setPaused(checked);
  });
  const autoStart = toggle('Start with this computer', 'Run PC Remote in the tray when you sign in.', (checked) => {
    void api.setAutoStart(checked).then(() => refreshSettings());
  });
  const autoStartNote = h('p', { class: 'small muted', attrs: { hidden: true } });

  const activity = h('ul', { class: 'activity' });

  let confirmTimer: ReturnType<typeof setTimeout> | undefined;
  const signOut = h('button', { class: 'btn danger-outline small', text: 'Log out', attrs: { type: 'button' } });
  signOut.addEventListener('click', () => {
    if (!signOut.classList.contains('confirm')) {
      signOut.classList.add('confirm');
      signOut.textContent = 'Click again to log out';
      confirmTimer = setTimeout(() => {
        signOut.classList.remove('confirm');
        signOut.textContent = 'Log out';
      }, 4000);
      return;
    }
    clearTimeout(confirmTimer);
    void run(signOut, () => api.signOut(), (m) => error.show(m));
  });
  const version = h('span', { class: 'small muted' });

  let scheduledAt: number | null = null;
  const scheduledText = h('span');
  const scheduledBanner = h(
    'div',
    { class: 'banner danger row between' },
    scheduledText,
    h('button', {
      class: 'btn small light',
      text: 'Cancel shutdown',
      attrs: { type: 'button' },
      on: { click: () => void api.cancelShutdown() },
    }),
  );
  const tick = () => {
    if (scheduledAt !== null) scheduledText.textContent = `Shutdown scheduled: ${formatCountdown(scheduledAt - Date.now())} left`;
  };
  const timer = setInterval(tick, 1000);

  const el = h(
    'main',
    { class: 'screen' },
    h('div', { class: 'row between' }, brand(), pill),
    banners.el,
    extraBanners,
    h('section', { class: 'card' }, nameRow, renameForm, accountLine, phoneLine, error.el),
    h('section', { class: 'card settings' }, pause.el, autoStart.el, autoStartNote),
    h('section', { class: 'card' }, h('h3', { text: 'Recent activity' }), activity),
    h(
      'footer',
      { class: 'row between' },
      version,
      h(
        'span',
        { class: 'row' },
        h('button', { class: 'link small', text: 'Open logs', attrs: { type: 'button' }, on: { click: () => void api.openLogs() } }),
        signOut,
      ),
    ),
  );

  const refreshSettings = async () => {
    settings = await api.getSettings();
    autoStart.input.checked = settings.autoStart;
    autoStart.input.disabled = !settings.autoStartSupported;
    autoStartNote.hidden = settings.autoStartSupported;
    autoStartNote.textContent = 'Start-at-login is only set up for the installed app (not in development).';
  };
  void refreshSettings();

  return {
    key: 'home',
    el,
    update(s) {
      banners.update(s);
      pill.replaceChildren(statusPill(s));
      nameText.textContent = s.deviceName ?? 'This PC';
      accountLine.textContent = `Signed in as ${s.email ?? 'unknown'} · Server ${s.serverUrl}`;
      phoneLine.textContent = s.webUrl
        ? `To control this PC, open ${s.webUrl} on your phone and sign in with the same account.`
        : 'To control this PC, open the PC Remote web app on your phone and sign in with the same account.';
      if (document.activeElement !== pause.input) pause.input.checked = s.paused;

      const items: HTMLElement[] = [];
      scheduledAt = s.scheduledShutdownAt;
      if (scheduledAt !== null) {
        tick();
        items.push(scheduledBanner);
      }
      if (s.paused) items.push(h('div', { class: 'banner warn', text: 'Remote control is paused. Commands from your phone are refused.' }));
      if (s.connection !== 'online' && s.connectionDetail) {
        items.push(h('div', { class: 'banner muted-banner', text: `Not connected: ${s.connectionDetail}` }));
      }
      extraBanners.replaceChildren(...items);

      activity.replaceChildren(
        ...(s.activity.length === 0
          ? [h('li', { class: 'empty muted small', text: 'No commands yet.' })]
          : s.activity.slice(0, 20).map((entry) =>
              h(
                'li',
                { class: entry.success ? 'ok' : 'fail' },
                h('span', { class: 'icon', text: entry.success ? '✓' : '✕', attrs: { 'aria-label': entry.success ? 'Succeeded' : 'Failed' } }),
                h('span', { class: 'what' }, h('strong', { text: entry.label }), h('span', { class: 'small muted block', text: entry.message })),
                h('time', { class: 'small muted', text: formatTime(entry.at) }),
              ),
            )),
      );
      version.textContent = `v${s.version}`;
    },
    dispose() {
      clearInterval(timer);
      clearTimeout(confirmTimer);
    },
  };
}

function loadingScreen(): Screen {
  return {
    key: 'loading',
    el: h('main', { class: 'screen center-screen' }, h('span', { class: 'spinner' })),
    update: () => undefined,
  };
}

// ----- routing ---------------------------------------------------------------------

function keyFor(s: AgentSnapshot): string {
  if (justPaired && s.phase === 'ready') return 'paired';
  switch (s.phase) {
    case 'loading':
      return 'loading';
    case 'signed_out':
      return 'auth';
    case 'naming':
      return 'naming';
    case 'ready':
      return s.paired ? 'home' : 'connect';
  }
}

function createScreen(key: string, s: AgentSnapshot): Screen {
  switch (key) {
    case 'auth':
      return authScreen();
    case 'naming':
      return namingScreen(s);
    case 'connect':
      return connectScreen();
    case 'paired':
      return pairedScreen(s);
    case 'home':
      return homeScreen();
    default:
      return loadingScreen();
  }
}

function render(): void {
  if (!snapshot) return;
  const key = keyFor(snapshot);
  if (!current || current.key !== key) {
    current?.dispose?.();
    current = createScreen(key, snapshot);
    root.replaceChildren(current.el);
  }
  current.update(snapshot);
}

api.onState((next) => {
  snapshot = next;
  render();
});
api.onPaired(() => {
  justPaired = true;
  render();
  setTimeout(() => {
    justPaired = false;
    render();
    void api.hideWindow();
  }, 2500);
});

root.replaceChildren(loadingScreen().el);
void api.getState().then((initial) => {
  snapshot ??= initial;
  render();
});
