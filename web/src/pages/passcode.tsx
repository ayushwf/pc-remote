/**
 * v2 passcode on the phone: the keypad that unlocks a PC, the "Unlocked · 4:32" chip and the
 * notices for PCs that still need a passcode.
 *
 * The passcode is encrypted on this phone for the PC's own key (end-to-end, the server only
 * relays it), checked by the PC, and answered with a 5-minute unlock token that is kept in
 * memory only and sent with each command.
 */
import {
  type DeviceDto,
  openUnlockReply,
  PASSCODE_MAX_LENGTH,
  PASSCODE_MIN_LENGTH,
  sealUnlockRequest,
  unlockGrantSchema,
  unlockKeyFingerprint,
} from '@pc-remote/shared';
import { Delete, KeyRound, Lock, LockKeyhole, LockOpen } from 'lucide-react';
import { type KeyboardEvent, useEffect, useId, useState } from 'react';
import { ApiError } from '../api/client.ts';
import { ErrorMessage } from '../components/common.tsx';
import { formatCountdown } from '../lib/format.ts';
import { haptics } from '../lib/haptics.ts';
import { useNow, useServices } from '../state/app.tsx';

export type LockState = 'none' | 'setup_needed' | 'locked' | 'unlocked';

export interface UnlockEntry {
  token: string;
  expiresAt: number;
}

/** What the PC page shows: controls, the keypad, or "set a passcode on the PC first". */
export function lockStateOf(device: DeviceDto, unlock: UnlockEntry | undefined, now: number): LockState {
  const passcode = device.features.includes('passcode') ? device.passcode : null;
  if (!passcode) return 'none';
  if (passcode.set) return unlock && unlock.expiresAt > now ? 'unlocked' : 'locked';
  return passcode.required ? 'setup_needed' : 'none';
}

// ----- the PC's key, remembered on this phone (trust on first use) -----------------------------

const PINNED_KEYS = 'pcr-unlock-keys';

function readPinned(): Record<string, string> {
  try {
    const value = JSON.parse(localStorage.getItem(PINNED_KEYS) ?? '{}') as unknown;
    return value && typeof value === 'object' ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function pinnedKeyOf(deviceId: string): string | null {
  return readPinned()[deviceId] ?? null;
}

export function pinKey(deviceId: string, key: string): void {
  try {
    localStorage.setItem(PINNED_KEYS, JSON.stringify({ ...readPinned(), [deviceId]: key }));
  } catch {
    // Storage unavailable (private mode): nothing to remember.
  }
}

function useSecurityCode(key: string | null): string | null {
  const [code, setCode] = useState<{ key: string; code: string } | null>(null);
  useEffect(() => {
    if (!key || !globalThis.crypto?.subtle) return;
    let cancelled = false;
    void unlockKeyFingerprint(key).then((value) => {
      if (!cancelled) setCode({ key, code: value });
    });
    return () => {
      cancelled = true;
    };
  }, [key]);
  return code && code.key === key ? code.code : null;
}

// ----- keypad -----------------------------------------------------------------------------------

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;

export function PasscodeGate({ device }: { device: DeviceDto }) {
  const { api, store } = useServices();
  const titleId = useId();
  const now = useNow(1000);
  const [digits, setDigits] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockedLocally, setLockedLocally] = useState<number | null>(null);
  const [acceptedKey, setAcceptedKey] = useState<string | null>(null);
  const code = useSecurityCode(device.unlockKey);

  const reported = device.passcode?.lockedUntil ? Date.parse(device.passcode.lockedUntil) : 0;
  const lockedUntil = Math.max(reported, lockedLocally ?? 0);
  // Lockout times are by the server's clock; this phone's own clock may be off.
  const serverNow = now + api.serverClockOffset;
  const locked = lockedUntil > serverNow;
  const pinned = pinnedKeyOf(device.id);
  const keyChanged = pinned !== null && device.unlockKey !== null && pinned !== device.unlockKey && acceptedKey !== device.unlockKey;

  const press = (digit: string) => {
    setError(null);
    setDigits((value) => (value.length < PASSCODE_MAX_LENGTH ? value + digit : value));
  };
  const backspace = () => setDigits((value) => value.slice(0, -1));

  const submit = async () => {
    if (busy || locked || keyChanged || digits.length < PASSCODE_MIN_LENGTH) return;
    const key = device.unlockKey;
    if (!key) {
      setError('This PC has not sent its security key yet. Wait a moment and try again.');
      return;
    }
    if (!globalThis.crypto?.subtle) {
      setError('Unlocking needs a secure (https) connection to PC Remote.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // Time-stamped by the server's clock: the PC checks the age against it, so a wrong clock on
      // this phone or on the PC does not matter.
      const { request, channel } = await sealUnlockRequest(key, device.id, { pin: digits, ts: Math.round(api.serverNow()) });
      const sealed = await api.unlock(device.id, request);
      const grant = unlockGrantSchema.parse(await openUnlockReply(channel, sealed));
      pinKey(device.id, key);
      haptics.success();
      store.setUnlock(device.id, grant.token, Date.now() + grant.expiresIn - 5_000);
    } catch (err) {
      haptics.error();
      if (err instanceof ApiError) {
        if (err.code === 'passcode_locked' && err.details.lockedUntil) setLockedLocally(Date.parse(err.details.lockedUntil));
        // The PC's key is not the one this phone used: fetch the current one for the next try.
        if (err.details.reason === 'key_mismatch') {
          void api.listDevices().then(
            (devices) => store.setDevices(devices),
            () => undefined,
          );
        }
        setError(err.message);
      } else {
        setError('Could not unlock. Check the connection and try again.');
      }
    } finally {
      setDigits('');
      setBusy(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (/^\d$/.test(event.key)) {
      event.preventDefault();
      press(event.key);
    } else if (event.key === 'Backspace') {
      event.preventDefault();
      backspace();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      void submit();
    }
  };

  const disabled = busy || locked || keyChanged;
  return (
    <section className="card passcode-gate span-all" aria-labelledby={titleId} onKeyDown={onKeyDown}>
      <div className="gate-head">
        <span className="gate-icon" aria-hidden="true">
          <LockKeyhole size={24} />
        </span>
        <div>
          <h2 id={titleId}>Enter the passcode</h2>
          <p className="muted small">{device.name} asks for its passcode before it can be controlled. An unlock lasts 5 minutes.</p>
        </div>
      </div>

      {keyChanged ? (
        <div className="notice warn key-changed" role="alert">
          <span>
            <strong>This PC's security code changed.</strong> That happens when PC Remote is reinstalled on it. If you did
            not do that, do not enter your passcode. The PC shows its code under Passcode: it must read{' '}
            <span className="mono">{code ?? '…'}</span>.
          </span>
          <button type="button" className="btn secondary small" onClick={() => setAcceptedKey(device.unlockKey)}>
            The codes match
          </button>
        </div>
      ) : null}

      <div className="pin-dots" role="status" aria-label={`${digits.length} digit${digits.length === 1 ? '' : 's'} entered`}>
        {Array.from({ length: Math.max(PASSCODE_MIN_LENGTH, digits.length) }, (_, i) => (
          <span key={i} className={i < digits.length ? 'pin-dot filled' : 'pin-dot'} />
        ))}
      </div>

      <div className="keypad" role="group" aria-label="Passcode keypad">
        {KEYS.map((digit) => (
          <button key={digit} type="button" className="key" disabled={disabled} onClick={() => press(digit)} data-haptic>
            {digit}
          </button>
        ))}
        <button type="button" className="key ghost" disabled={disabled || digits.length === 0} onClick={() => setDigits('')} aria-label="Clear">
          C
        </button>
        <button type="button" className="key" disabled={disabled} onClick={() => press('0')} data-haptic>
          0
        </button>
        <button type="button" className="key ghost" disabled={disabled || digits.length === 0} onClick={backspace} aria-label="Delete the last digit">
          <Delete size={22} aria-hidden="true" />
        </button>
      </div>

      <button
        type="button"
        className="btn primary wide"
        disabled={disabled || digits.length < PASSCODE_MIN_LENGTH}
        onClick={() => void submit()}
      >
        <LockOpen size={18} aria-hidden="true" /> {busy ? 'Checking on the PC…' : 'Unlock'}
      </button>
      {locked ? (
        <p className="notice warn" role="status">
          <Lock size={16} aria-hidden="true" />
          <span>Too many wrong passcodes. Try again in {formatCountdown(lockedUntil - serverNow)}.</span>
        </p>
      ) : (
        <ErrorMessage>{error}</ErrorMessage>
      )}
      <p className="muted small gate-foot">
        {code ? (
          <>
            Security code <span className="mono">{code}</span>, the same as in PC Remote on the PC.{' '}
          </>
        ) : null}
        Forgot the passcode? Reset it in PC Remote on the PC.
      </p>
    </section>
  );
}

/** Shown on a newly paired PC until a passcode is set on it. */
export function PasscodeSetupNeeded({ device }: { device: DeviceDto }) {
  return (
    <section className="card passcode-gate span-all">
      <div className="gate-head">
        <span className="gate-icon" aria-hidden="true">
          <KeyRound size={24} />
        </span>
        <div>
          <h2>Finish setting up {device.name}</h2>
          <p className="muted small">
            Choose a passcode in PC Remote on the PC. Your phone will ask for it before it can control the PC; it is kept
            only on the PC.
          </p>
        </div>
      </div>
    </section>
  );
}

/** "Unlocked · 4:32" with a button to lock again right away. */
export function UnlockedChip({ deviceId, expiresAt }: { deviceId: string; expiresAt: number }) {
  const { store } = useServices();
  const now = useNow(1000);
  return (
    <button
      type="button"
      className="unlocked-chip"
      onClick={() => store.clearUnlock(deviceId)}
      aria-label={`Unlocked for ${formatCountdown(expiresAt - now)}. Lock now`}
      data-haptic
    >
      <LockOpen size={14} aria-hidden="true" />
      <span>{formatCountdown(expiresAt - now)}</span>
    </button>
  );
}
