import { emailSchema, firstIssueMessage, PASSWORD_MIN_LENGTH, passwordSchema } from '@pc-remote/shared';
import { type FormEvent, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { ErrorMessage } from '../components/common.tsx';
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

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const parsedEmail = emailSchema.safeParse(email);
    if (!parsedEmail.success) {
      setError(firstIssueMessage(parsedEmail.error));
      return;
    }
    if (signup) {
      const parsedPassword = passwordSchema.safeParse(password);
      if (!parsedPassword.success) {
        setError(firstIssueMessage(parsedPassword.error));
        return;
      }
      if (password !== confirm) {
        setError('The passwords do not match.');
        return;
      }
    } else if (!password) {
      setError('Enter your password.');
      return;
    }
    setBusy(true);
    try {
      if (signup) await api.signup(parsedEmail.data, password);
      else await api.login(parsedEmail.data, password);
      void navigate(returnTo, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
      setBusy(false);
    }
  };

  return (
    <main className="auth-page">
      <div className="auth-brand">
        <img src="/favicon.svg" alt="" width={56} height={56} />
        <h1>PC Remote</h1>
        <p className="muted">Control your PC from your phone, from anywhere.</p>
      </div>
      <form className="card form" onSubmit={(event) => void submit(event)} noValidate>
        <h2>{signup ? 'Create your account' : 'Sign in'}</h2>
        <label className="field">
          <span>Email</span>
          <input
            type="email"
            autoComplete="username"
            inputMode="email"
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
        <button type="submit" className="btn primary wide" disabled={busy}>
          {busy ? 'Please wait…' : signup ? 'Create account' : 'Sign in'}
        </button>
      </form>
      <p className="center muted">
        {signup ? 'Already have an account? ' : 'New to PC Remote? '}
        <Link to={signup ? '/login' : '/signup'} state={location.state as unknown}>
          {signup ? 'Sign in' : 'Create an account'}
        </Link>
      </p>
    </main>
  );
}

export function LoginPage() {
  return <AuthForm mode="login" />;
}

export function SignupPage() {
  return <AuthForm mode="signup" />;
}
