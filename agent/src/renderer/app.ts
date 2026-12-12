/** Main window: sign in, name the PC, pair with the phone, then status and settings. */
import { Activity, Check, KeyRound, Laptop, PencilLine, RefreshCw, ShieldCheck, SlidersHorizontal, Smartphone, X } from 'lucide';
import type { AgentSnapshot, IpcResult, PairingInfo, UiSettings } from '../contract.ts';
import { applyTheme, brandMark, byId, formatCountdown, formatTime, h, icon, type Theme } from './dom.ts';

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
    brandMark(subtitle ? 52 : 42),
    h(
      'div',
      {},
      h('h1', {}, 'PC ', h('span', { class: 'accent', text: 'Remote' })),
      subtitle ? h('p', { class: 'muted', text: subtitle }) : null,
    ),
  );
}

/** Card heading with an icon tile. */
function cardTitle(node: Parameters<typeof icon>[0], title: string): HTMLElement {
  return h('div', { class: 'card-title' }, h('span', { class: 'card-icon' }, icon(node, 17)), h('h2', { text: title }));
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
      cardTitle(Laptop, 'Name this PC'),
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
  // Widths are set through element.style (CSSOM), which the CSP allows; style="" attributes are blocked.
  const expiryFill = h('span');
  expiryFill.style.width = '100%';
  const expiryBar = h('div', { class: 'expiry-bar', attrs: { 'aria-hidden': 'true' } }, expiryFill);
  const webUrl = h('span', { class: 'mono' });
  const email = h('strong');
  const status = h('div', { class: 'status-line' });
  const newCode = h('button', { class: 'btn secondary', text: 'New code', attrs: { type: 'button' } });
  newCode.prepend(icon(RefreshCw, 16));
  let info: PairingInfo | null = null;
  let disposed = false;

  const tick = () => {
    if (!info) return;
    const left = Date.parse(info.expiresAt) - Date.now();
    if (left <= 0) {
      expiry.textContent = 'This code has expired. Get a new code.';
      code.classList.add('expired');
      qr.classList.add('expired');
      expiryFill.style.width = '0%';
    } else {
      expiry.textContent = `Code expires in ${formatCountdown(left)}`;
      expiryFill.style.width = `${Math.min(100, (left / (info.ttlSeconds * 1000)) * 100)}%`;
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
      cardTitle(Smartphone, 'Connect your phone'),
      h(
        'ol',
        { class: 'steps' },
        // One span per step: each direct child of the grid <li> would otherwise get its own cell.
        h('li', {}, h('span', {}, 'On your phone, open ', webUrl, ' and sign in as ', email, '.')),
        h('li', { text: 'Tap "Pair a PC", then scan this QR code or type the 6-digit code.' }),
      ),
      h('div', { class: 'qr-wrap' }, qrPlaceholder, qr),
      code,
      expiryBar,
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
    h('div', { class: 'check', attrs: { 'aria-hidden': 'true' } }, icon(Check, 48)),
    h('h2', { text: 'Paired' }),
    h('p', { text: `You can now control ${s.deviceName ?? 'this PC'} from your phone.` }),
    h('p', { class: 'muted', text: 'PC Remote keeps running in the system tray.' }),
  );
  return { key: 'paired', el, update: () => undefined };
}

// ----- passcode ----------------------------------------------------------------------

type PasscodeMode = 'set' | 'change' | 'reset';

const PASSCODE_PATTERN = /^\d{4,8}$/;

function passcodeField(label: string, autocomplete: string): { el: HTMLElement; input: HTMLInputElement } {
  const input = h('input', {
    attrs: {
      type: 'password',
      inputmode: 'numeric',
      pattern: '[0-9]*',
      maxlength: '8',
      autocomplete,
      spellcheck: 'false',
      'aria-label': label,
    },
  });
  // Digits only, as typed.
  input.addEventListener('input', () => {
    const digits = input.value.replace(/\D/g, '').slice(0, 8);
    if (digits !== input.value) input.value = digits;
  });
  return { el: h('label', { class: 'field' }, h('span', { text: label }), input), input };
}

/** Set, change or reset the passcode. Only ever shown in this window, on the PC itself. */
function passcodeForm(mode: PasscodeMode, onDone: () => void, onCancel?: () => void): HTMLElement {
  const error = errorBox();
  const current = passcodeField('Current passcode', 'current-password');
  const next = passcodeField(mode === 'change' ? 'New passcode' : 'Passcode (4 to 8 digits)', 'new-password');
  const repeat = passcodeField('Repeat it', 'new-password');
  const submit = h('button', {
    class: 'btn primary',
    text: { set: 'Set passcode', change: 'Change passcode', reset: 'Reset passcode' }[mode],
    attrs: { type: 'submit' },
  });
  const form = h(
    'form',
    {
      class: 'stack passcode-form',
      attrs: { novalidate: true },
      on: {
        submit: (event) => {
          event.preventDefault();
          if (mode === 'change' && !PASSCODE_PATTERN.test(current.input.value)) {
            error.show('Enter your current passcode.');
            return;
          }
          if (!PASSCODE_PATTERN.test(next.input.value)) {
            error.show('Use 4 to 8 digits.');
            return;
          }
          if (next.input.value !== repeat.input.value) {
            error.show('The two passcodes are not the same.');
            return;
          }
          error.show(null);
          const action =
            mode === 'reset'
              ? () => api.resetPasscode(next.input.value)
              : () => api.setPasscode(next.input.value, mode === 'change' ? current.input.value : undefined);
          void run(submit, action, (m) => error.show(m === 'Cancelled.' ? null : m)).then((result) => {
            for (const field of [current, next, repeat]) field.input.value = '';
            if (result.ok) onDone();
          });
        },
      },
    },
    mode === 'change' ? current.el : null,
    next.el,
    repeat.el,
    error.el,
    h(
      'div',
      { class: 'row' },
      submit,
      onCancel ? h('button', { class: 'btn secondary', text: 'Cancel', attrs: { type: 'button' }, on: { click: onCancel } }) : null,
    ),
  );
  setTimeout(() => (mode === 'change' ? current.input : next.input).focus(), 0);
  return form;
}

function securityCodeLine(): { el: HTMLElement; update(s: AgentSnapshot): void } {
  const code = h('strong', { class: 'mono' });
  const el = h('p', { class: 'small muted' }, 'Security code ', code, ': your phone shows the same code when you unlock.');
  return {
    el,
    update(s) {
      code.textContent = s.securityCode ?? '…';
      el.hidden = !s.securityCode;
    },
  };
}

/** Right after pairing: a passcode is required before the phone can control this PC. */
function passcodeSetupScreen(): Screen {
  const code = securityCodeLine();
  const el = h(
    'main',
    { class: 'screen' },
    brand('Almost done'),
    h(
      'section',
      { class: 'card stack' },
      cardTitle(KeyRound, 'Choose a passcode'),
      h('p', { text: 'Your phone asks for this passcode before it can control this PC. It is stored only on this PC, never on the server.' }),
      passcodeForm('set', () => void api.hideWindow()),
      code.el,
    ),
  );
  return { key: 'passcode-setup', el, update: (s) => code.update(s) };
}

/** Passcode card on the home screen: status, change, forgot (reset), or set one. */
function passcodeCard(): { el: HTMLElement; update(s: AgentSnapshot): void; promptToSet(): void } {
  const status = h('p');
  const lockLine = h('p', { class: 'small warn-text', attrs: { hidden: true } });
  const code = securityCodeLine();
  const body = h('div', { class: 'stack' });
  let editing: PasscodeMode | null = null;
  let last: AgentSnapshot | null = null;
  const show = (mode: PasscodeMode | null) => {
    editing = mode;
    if (last) render(last);
  };
  const render = (s: AgentSnapshot) => {
    if (editing) {
      body.replaceChildren(passcodeForm(editing, () => show(null), () => show(null)));
      return;
    }
    const buttons = s.passcode.set
      ? [
          h('button', { class: 'btn secondary small', text: 'Change passcode', attrs: { type: 'button' }, on: { click: () => show('change') } }),
          h('button', { class: 'link small', text: 'Forgot passcode?', attrs: { type: 'button' }, on: { click: () => show('reset') } }),
        ]
      : [h('button', { class: 'btn primary small', text: 'Set a passcode', attrs: { type: 'button' }, on: { click: () => show('set') } })];
    body.replaceChildren(h('div', { class: 'row' }, ...buttons));
  };
  const el = h('section', { class: 'card stack passcode-card' }, cardTitle(ShieldCheck, 'Passcode'), status, lockLine, body, code.el);
  return {
    el,
    update(s) {
      const changed = !last || last.passcode.set !== s.passcode.set;
      last = s;
      status.textContent = s.passcode.set
        ? 'On: your phone must enter the passcode, and unlocks last 5 minutes.'
        : 'Off: anyone signed in to your account can control this PC. Add a passcode for extra protection.';
      lockLine.hidden = s.passcode.lockedUntil === null;
      if (s.passcode.lockedUntil !== null) {
        lockLine.textContent = `Too many wrong passcodes were entered from a phone. Passcode entry is locked until ${formatTime(s.passcode.lockedUntil)}.`;
      }
      code.update(s);
      if (changed && !editing) render(s);
    },
    promptToSet() {
      show('set');
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
  };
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
  const nameIcon = h('span', { class: 'card-icon' }, icon(PencilLine, 17));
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
    h('div', { class: 'row' }, nameIcon, nameText),
    h('button', {
      class: 'btn ghost small',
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
  const keepAwake = toggle('Keep this PC awake', 'Stop it from going to sleep until you turn this off (also from your phone).', (checked) => {
    void api.setKeepAwake(checked);
  });
  const tabsSharing = toggle(
    'Let my phone see open browser tabs',
    'Read-only: after unlocking with the passcode, your phone can list the tab titles open in Chrome, Edge, Brave and Firefox. This PC shows a notification every time, and the tray icon shows an eye while this is on. Can only be switched on here.',
    (checked) => {
      void api.setTabsSharing(checked).then((result) => {
        if (!result.ok && result.error !== 'Cancelled.') error.show(result.error);
        if (!result.ok && snapshot) tabsSharing.input.checked = snapshot.tabsSharing;
      });
    },
  );
  const tabsNote = h('p', { class: 'small muted', attrs: { hidden: true }, text: 'Set a passcode first: viewing browser tabs needs one.' });

  // Appearance: dark (default) or light, saved on this PC and used by every PC Remote window.
  const themeButtons = (['dark', 'light'] as const).map((value) =>
    h('button', {
      text: value === 'dark' ? 'Dark' : 'Light',
      attrs: { type: 'button', 'aria-pressed': 'false', 'data-theme-option': value },
      on: {
        click: () => {
          applyTheme(value);
          markTheme(value);
          void api.setTheme(value);
        },
      },
    }),
  );
  const markTheme = (theme: Theme) => {
    for (const button of themeButtons) button.setAttribute('aria-pressed', String(button.dataset.themeOption === theme));
  };
  const appearance = h(
    'div',
    { class: 'setting-row' },
    h('span', { class: 'toggle-text' }, h('strong', { text: 'Appearance' }), h('span', { class: 'small muted', text: 'Also used for notices and messages.' })),
    h('div', { class: 'segmented', attrs: { role: 'group', 'aria-label': 'Theme' } }, ...themeButtons),
  );

  const activity = h('ul', { class: 'activity' });
  const passcode = passcodeCard();
  const passcodePrompt = h(
    'div',
    { class: 'banner info row between' },
    h('span', { text: 'Protect this PC with a passcode: your phone will need it to control this PC.' }),
    h('button', { class: 'btn small primary', text: 'Set passcode', attrs: { type: 'button' }, on: { click: () => passcode.promptToSet() } }),
  );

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

  let scheduled: AgentSnapshot['scheduled'] = null;
  const scheduledText = h('span');
  const scheduledBanner = h(
    'div',
    { class: 'banner danger row between' },
    scheduledText,
    h('button', {
      class: 'btn small light',
      text: 'Cancel',
      attrs: { type: 'button' },
      on: { click: () => void api.cancelShutdown() },
    }),
  );
  const tick = () => {
    if (!scheduled) return;
    const what = { shutdown: 'Shutdown', restart: 'Restart', sleep: 'Sleep' }[scheduled.action];
    scheduledText.textContent = `${what} at ${formatTime(scheduled.at)} · in ${timeLeft(scheduled.at - Date.now())}`;
  };
  const timer = setInterval(tick, 1000);

  const el = h(
    'main',
    { class: 'screen' },
    h('div', { class: 'row between' }, brand(), pill),
    banners.el,
    extraBanners,
    h('section', { class: 'card' }, nameRow, renameForm, accountLine, phoneLine, error.el),
    passcode.el,
    h(
      'section',
      { class: 'card settings' },
      cardTitle(SlidersHorizontal, 'Settings'),
      pause.el,
      keepAwake.el,
      tabsSharing.el,
      tabsNote,
      autoStart.el,
      autoStartNote,
      appearance,
    ),
    h('section', { class: 'card' }, cardTitle(Activity, 'Recent activity'), activity),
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
    markTheme(settings.theme);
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
      keepAwake.el.hidden = !s.features.includes('keep_awake');
      if (document.activeElement !== keepAwake.input) keepAwake.input.checked = s.keepAwake;
      tabsSharing.el.hidden = !s.features.includes('browser_tabs');
      tabsSharing.input.checked = s.tabsSharing;
      tabsSharing.input.disabled = !s.passcode.set && !s.tabsSharing;
      tabsNote.hidden = tabsSharing.el.hidden || s.passcode.set;

      const items: HTMLElement[] = [];
      scheduled = s.scheduled;
      if (scheduled) {
        tick();
        items.push(scheduledBanner);
      }
      if (s.paused) items.push(h('div', { class: 'banner warn', text: 'Remote control is paused. Commands from your phone are refused.' }));
      if (!s.passcode.set && s.features.includes('passcode')) items.push(passcodePrompt);
      passcode.el.hidden = !s.features.includes('passcode');
      passcode.update(s);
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
                h('span', { class: 'icon', attrs: { role: 'img', 'aria-label': entry.success ? 'Succeeded' : 'Failed' } }, icon(entry.success ? Check : X, 15)),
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

/** "4:59" under an hour, otherwise "3 h 12 min". */
function timeLeft(ms: number): string {
  if (ms < 3_600_000) return formatCountdown(ms);
  const minutes = Math.ceil(ms / 60_000);
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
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
      if (!s.paired) return 'connect';
      return s.passcode.required && !s.passcode.set ? 'passcode-setup' : 'home';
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
    case 'passcode-setup':
      return passcodeSetupScreen();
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
    // A newly paired PC asks for a passcode first; the window hides once it is set.
    if (!(snapshot?.passcode.required && !snapshot.passcode.set)) void api.hideWindow();
  }, 2500);
});

root.replaceChildren(loadingScreen().el);
void api.getSettings().then((s) => {
  settings = s;
  applyTheme(s.theme);
});
void api.getState().then((initial) => {
  snapshot ??= initial;
  render();
});
