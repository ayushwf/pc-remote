import { type DeviceDto, extractPairingCode } from '@pc-remote/shared';
import { type ClipboardEvent, type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { ApiError } from '../api/client.ts';
import { Camera, Check, KeyRound, ScanLine } from 'lucide-react';
import { ErrorMessage, Section, TopBar } from '../components/common.tsx';
import { QrScanner } from '../components/QrScanner.tsx';
import { haptics } from '../lib/haptics.ts';
import { useServices } from '../state/app.tsx';

type PairState = { kind: 'idle' } | { kind: 'busy' } | { kind: 'error'; message: string } | { kind: 'done'; device: DeviceDto };

function pairingError(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'invalid_code':
        return 'That code is wrong or has expired. Check the code on your PC (or get a new one there) and try again.';
      case 'rate_limited':
        return 'Too many attempts. Wait a minute, then try again.';
      case 'validation_error':
        return 'Enter the 6-digit code shown on your PC.';
      default:
        return err.message;
    }
  }
  return 'Pairing failed. Please try again.';
}

export function PairPage() {
  const { api, store } = useServices();
  const navigate = useNavigate();
  const location = useLocation();
  // A QR scan opens …/pair#code=123456 (the code is in the fragment, so it never reaches server logs).
  const [codeFromUrl] = useState(() => extractPairingCode(location.hash));
  const [code, setCode] = useState(codeFromUrl ?? '');
  const [state, setState] = useState<PairState>(() => (codeFromUrl ? { kind: 'busy' } : { kind: 'idle' }));
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const autoSubmitted = useRef(false);

  const pair = useCallback(
    (value: string) =>
      api.confirmPairing(value).then(
        (device) => {
          store.upsertDevice(device);
          haptics.success();
          setState({ kind: 'done', device });
        },
        (err: unknown) => {
          haptics.error();
          setState({ kind: 'error', message: pairingError(err) });
        },
      ),
    [api, store],
  );

  const confirm = useCallback(
    (value: string) => {
      setState({ kind: 'busy' });
      void pair(value);
    },
    [pair],
  );

  useEffect(() => {
    if (!codeFromUrl || autoSubmitted.current) return;
    autoSubmitted.current = true;
    void navigate('/pair', { replace: true }); // drop the code from the address bar and history
    void pair(codeFromUrl);
  }, [codeFromUrl, pair, navigate]);

  const onScan = useCallback(
    (text: string) => {
      const scanned = extractPairingCode(text);
      if (!scanned) {
        setScanError('That QR code is not a PC Remote pairing code.');
        return false;
      }
      setScanning(false);
      setScanError(null);
      setCode(scanned);
      confirm(scanned);
      return true;
    },
    [confirm],
  );
  const onScanError = useCallback((message: string) => {
    setScanning(false);
    setScanError(message);
  }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (/^\d{6}$/.test(code)) confirm(code);
    else setState({ kind: 'error', message: 'Enter the 6-digit code shown on your PC.' });
  };

  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = extractPairingCode(event.clipboardData.getData('text/plain'));
    if (pasted) {
      event.preventDefault();
      setCode(pasted);
    }
  };

  if (state.kind === 'done') {
    return (
      <>
        <TopBar title="Pair a PC" back="/" />
        <main className="page">
          <section className="card success" role="status">
            <div className="success-art">
              <Check size={42} strokeWidth={2.5} aria-hidden="true" />
            </div>
            <h2>Paired with {state.device.name}</h2>
            <p className="muted">You can now control this PC from your phone.</p>
            <button
              type="button"
              className="btn primary wide"
              onClick={() => void navigate(`/devices/${state.device.id}`, { replace: true })}
              data-haptic
            >
              Open {state.device.name}
            </button>
            <Link to="/" className="btn ghost wide">
              Back to my PCs
            </Link>
          </section>
        </main>
      </>
    );
  }

  const busy = state.kind === 'busy';
  return (
    <>
      <TopBar title="Pair a PC" back="/" />
      <main className="page">
        <Section icon={<ScanLine size={18} />} title="Scan the QR code">
          <p className="muted">Open PC Remote on your computer. It shows a QR code and a 6-digit code.</p>
          {scanning ? (
            <>
              <QrScanner onResult={onScan} onError={onScanError} />
              <button type="button" className="btn secondary wide" onClick={() => setScanning(false)} data-haptic>
                Stop camera
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn primary wide"
              onClick={() => {
                setScanError(null);
                setScanning(true);
              }}
              disabled={busy}
              data-haptic
            >
              <Camera size={20} aria-hidden="true" /> Scan QR code
            </button>
          )}
          <ErrorMessage>{scanError}</ErrorMessage>
        </Section>

        <div className="divider" role="separator">
          <span>or</span>
        </div>

        <form className="card form" onSubmit={submit} noValidate>
          <div className="section-head">
            <span className="section-icon" aria-hidden="true">
              <KeyRound size={18} />
            </span>
            <h2>Type the code</h2>
          </div>
          <label className="field">
            <span>6-digit code</span>
            <input
              className="code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={6}
              placeholder="123456"
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
              onPaste={onPaste}
              aria-describedby="code-help"
            />
          </label>
          <p id="code-help" className="hint">
            Codes expire after 5 minutes. Get a new one on the PC if needed.
          </p>
          {state.kind === 'error' ? <ErrorMessage>{state.message}</ErrorMessage> : null}
          <button type="submit" className="btn primary wide" disabled={busy || code.length !== 6} data-haptic>
            {busy ? 'Pairing…' : 'Pair'}
          </button>
        </form>
      </main>
    </>
  );
}
