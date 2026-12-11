import { emailSchema, firstIssueMessage, PASSWORD_MIN_LENGTH, passwordSchema } from '@pc-remote/shared';
import { Globe, Lock, Zap } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { BrandMark, ErrorMessage, ThemeToggle } from '../components/common.tsx';
import { haptics } from '../lib/haptics.ts';
import { useServices } from '../state/app.tsx';

/** Where to go after signing in (e.g. back to /pair#code=… when opened from a QR code). */
export function useReturnTo(): string {
  const state = useLocation().state as { from?: unknown } | null;
  return typeof state?.from === 'string' && state.from.startsWith('/') ? state.from : '/';
}

function AuthForm({ mode }: { mode: 'login' | 'signup' }) {
  const { api } = useServices();
  const navigate = useNavigate();
  const location = useLocation();
  const returnTo = useReturnTo();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const signup = mode === 'signup';

  const fail = (message: string) => {
    haptics.error();
    setError(message);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const parsedEmail = emailSchema.safeParse(email);
    if (!parsedEmail.success) {
      fail(firstIssueMessage(parsedEmail.error));
      return;
    }
    if (signup) {
      const parsedPassword = passwordSchema.safeParse(password);
      if (!parsedPassword.success) {
        fail(firstIssueMessage(parsedPassword.error));
        return;
      }
      if (password !== confirm) {
        fail('The passwords do not match.');
        return;
      }
    } else if (!password) {
      fail('Enter your password.');
      return;
    }
    setBusy(true);
    try {
      if (signup) await api.signup(parsedEmail.data, password);
      else await api.login(parsedEmail.data, password);
      haptics.success();
      void navigate(returnTo, { replace: true });
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
      setBusy(false);
    }
  };

  return (
    <main className="auth-page">
      <div className="auth-corner">
        <ThemeToggle />
      </div>
      <div className="auth-brand">
        <BrandMark size={68} />
        <h1>
          PC <span className="gradient-text">Remote</span>
        </h1>
        <p>Control your PC from your phone, from anywhere.</p>
      </div>
      <form className="card form" onSubmit={(event) => void submit(event)} noValidate>
        <h2>{signup ? 'Create your account' : 'Sign in'}</h2>
        <label className="field">
          <span>Email</span>
          <input
            type="email"
            autoComplete="username"
            inputMode="email"
            placeholder="you@example.com"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
        </label>
        <label className="field">
          <span>Password</span>
          <input
            type="password"
            autoComplete={signup ? 'new-password' : 'current-password'}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
        </label>
        {signup ? (
          <>
            <label className="field">
              <span>Confirm password</span>
              <input
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={(event) => setConfirm(event.target.value)}
                required
              />
            </label>
            <p className="hint">At least {PASSWORD_MIN_LENGTH} characters.</p>
          </>
        ) : null}
        <ErrorMessage>{error}</ErrorMessage>
        <button type="submit" className="btn primary wide" disabled={busy} data-haptic>
          {busy ? 'Please wait…' : signup ? 'Create account' : 'Sign in'}
        </button>
      </form>
      <p className="auth-switch">
        {signup ? 'Already have an account? ' : 'New to PC Remote? '}
        <Link to={signup ? '/login' : '/signup'} state={location.state as unknown}>
          {signup ? 'Sign in' : 'Create an account'}
        </Link>
      </p>
      <div className="feature-strip" aria-hidden="true">
        <span>
          <Zap size={14} /> Instant
        </span>
        <span>
          <Lock size={14} /> Private to you
        </span>
        <span>
          <Globe size={14} /> From anywhere
        </span>
      </div>
    </main>
  );
}

export function LoginPage() {
  return <AuthForm mode="login" />;
}

export function SignupPage() {
  return <AuthForm mode="signup" />;
}
