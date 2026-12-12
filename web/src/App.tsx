import { CloudOff, RefreshCw } from 'lucide-react';
import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router';
import { BrandMark, Spinner } from './components/common.tsx';
import { LoginPage, SignupPage, useReturnTo } from './pages/AuthPages.tsx';
import { BrowserTabsPage } from './pages/BrowserTabsPage.tsx';
import { DashboardPage } from './pages/DashboardPage.tsx';
import { DevicePage } from './pages/DevicePage.tsx';
import { PairPage } from './pages/PairPage.tsx';
import { DeviceSettingsPage, SettingsPage } from './pages/SettingsPages.tsx';
import { useAuth } from './state/app.tsx';

function Splash() {
  return (
    <main className="splash">
      <BrandMark size={72} />
      <Spinner label="Starting PC Remote" />
    </main>
  );
}

function ConnectionError({ message, onRetry }: { message: string | null; onRetry: () => void }) {
  return (
    <main className="splash">
      <div className="empty-art" aria-hidden="true">
        <CloudOff size={36} />
      </div>
      <h1>Can&apos;t reach PC Remote</h1>
      <p role="alert" className="muted">
        {message ?? 'Cannot reach the server.'}
      </p>
      <button type="button" className="btn primary" onClick={onRetry} data-haptic>
        <RefreshCw size={18} aria-hidden="true" /> Try again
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
  const location = useLocation();
  return (
    // Re-keyed per page so each navigation plays the page-in transition.
    <div key={location.pathname} className="route-view">
      <Routes location={location}>
        <Route element={<PublicOnly />}>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/signup" element={<SignupPage />} />
        </Route>
        <Route element={<RequireAuth />}>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/pair" element={<PairPage />} />
          <Route path="/devices/:id" element={<DevicePage />} />
          <Route path="/devices/:id/settings" element={<DeviceSettingsPage />} />
          <Route path="/devices/:id/tabs" element={<BrowserTabsPage />} />
          <Route path="/settings" element={<SettingsPage />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </div>
  );
}
