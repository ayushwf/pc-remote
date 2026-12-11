import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router';
import { Spinner } from './components/common.tsx';
import { LoginPage, SignupPage, useReturnTo } from './pages/AuthPages.tsx';
import { DashboardPage } from './pages/DashboardPage.tsx';
import { DevicePage } from './pages/DevicePage.tsx';
import { PairPage } from './pages/PairPage.tsx';
import { DeviceSettingsPage, SettingsPage } from './pages/SettingsPages.tsx';
import { useAuth } from './state/app.tsx';

function Splash() {
  return (
    <main className="splash">
      <img src="/favicon.svg" alt="" width={64} height={64} />
      <Spinner label="Starting PC Remote" />
    </main>
  );
}

function ConnectionError({ message, onRetry }: { message: string | null; onRetry: () => void }) {
  return (
    <main className="splash">
      <img src="/favicon.svg" alt="" width={64} height={64} />
      <p role="alert">{message ?? 'Cannot reach the server.'}</p>
      <button type="button" className="btn primary" onClick={onRetry}>
        Try again
      </button>
    </main>
  );
}

/** Pages that need a signed-in user. Others are sent to /login and brought back afterwards. */
function RequireAuth() {
  const auth = useAuth();
  const location = useLocation();
  if (auth.status === 'loading') return <Splash />;
  if (auth.status === 'error') return <ConnectionError message={auth.error} onRetry={auth.retry} />;
  if (auth.status === 'signed_out') {
    const from = `${location.pathname}${location.search}${location.hash}`;
    return <Navigate to="/login" replace state={{ from }} />;
  }
  return <Outlet />;
}

/** Login and signup: a signed-in user goes straight on. */
function PublicOnly() {
  const auth = useAuth();
  const returnTo = useReturnTo();
  if (auth.status === 'loading') return <Splash />;
  if (auth.status === 'signed_in') return <Navigate to={returnTo} replace />;
  return <Outlet />;
}

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<PublicOnly />}>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/signup" element={<SignupPage />} />
      </Route>
      <Route element={<RequireAuth />}>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/pair" element={<PairPage />} />
        <Route path="/devices/:id" element={<DevicePage />} />
        <Route path="/devices/:id/settings" element={<DeviceSettingsPage />} />
        <Route path="/settings" element={<SettingsPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
