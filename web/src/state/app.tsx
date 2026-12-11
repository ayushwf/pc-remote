/** React wiring: services (API client, store, live socket), auth state and data sync. */
import type { UserDto } from '@pc-remote/shared';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ApiClient } from '../api/client.ts';
import { LiveClient, type LiveFactory } from '../api/live.ts';
import { Store, type StoreState } from './store.ts';

export interface Services {
  api: ApiClient;
  store: Store;
  createLive: LiveFactory;
}

export function createServices(baseUrl: string = import.meta.env.VITE_API_URL ?? ''): Services {
  const api = new ApiClient(baseUrl.replace(/\/+$/, ''));
  return { api, store: new Store(), createLive: (handlers) => new LiveClient(api, handlers) };
}

const ServicesContext = createContext<Services | null>(null);

export function useServices(): Services {
  const services = useContext(ServicesContext);
  if (!services) throw new Error('useServices must be used inside <AppProviders>');
  return services;
}

/** Subscribes to part of the store. The selector must return stable references. */
export function useStore<T>(selector: (state: StoreState) => T): T {
  const { store } = useServices();
  return useSyncExternalStore(store.subscribe, () => selector(store.getState()));
}

// ----- auth ------------------------------------------------------------------------

export type AuthStatus = 'loading' | 'signed_in' | 'signed_out' | 'error';

export interface AuthState {
  status: AuthStatus;
  user: UserDto | null;
  error: string | null;
  retry: () => void;
}

const AuthContext = createContext<AuthState | null>(null);

export function useAuth(): AuthState {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error('useAuth must be used inside <AppProviders>');
  return auth;
}

function AuthProvider({ children }: { children: ReactNode }) {
  const { api, store } = useServices();
  const [state, setState] = useState<Omit<AuthState, 'retry'>>({ status: 'loading', user: null, error: null });
  const [attempt, setAttempt] = useState(0);

  useEffect(
    () =>
      api.onAuthChange((user) => {
        setState({ status: user ? 'signed_in' : 'signed_out', user, error: null });
        if (!user) store.reset();
      }),
    [api, store],
  );

  useEffect(() => {
    let cancelled = false;
    api.restoreSession().then(
      (user) => {
        if (!cancelled) setState({ status: user ? 'signed_in' : 'signed_out', user, error: null });
      },
      (err: unknown) => {
        if (!cancelled) {
          setState({ status: 'error', user: null, error: err instanceof Error ? err.message : 'Cannot reach the server.' });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, attempt]);

  const retry = useCallback(() => {
    setState({ status: 'loading', user: null, error: null });
    setAttempt((n) => n + 1);
  }, []);
  const value = useMemo(() => ({ ...state, retry }), [state, retry]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** While signed in: loads the device list and keeps the live socket open. */
function DataSync() {
  const { api, store, createLive } = useServices();
  const { status } = useAuth();

  useEffect(() => {
    if (status !== 'signed_in') return;
    let cancelled = false;
    const load = () =>
      api.listDevices().then(
        (devices) => {
          if (!cancelled) store.setDevices(devices);
        },
        (err: unknown) => {
          if (!cancelled) store.setLoadError(err instanceof Error ? err.message : 'Could not load your PCs.');
        },
      );
    void load();
    const live = createLive({
      onMessage: (message) => {
        store.apply(message);
        // After (re)connecting, refetch names/pairings that may have changed meanwhile.
        if (message.type === 'auth_ok') void load();
      },
      onConnectionChange: (connected) => store.setLive(connected),
    });
    live.start();
    return () => {
      cancelled = true;
      live.stop();
    };
  }, [status, api, store, createLive]);

  return null;
}

export function AppProviders({ services, children }: { services: Services; children: ReactNode }) {
  return (
    <ServicesContext.Provider value={services}>
      <AuthProvider>
        <DataSync />
        {children}
      </AuthProvider>
    </ServicesContext.Provider>
  );
}

/** Re-renders every `intervalMs` (for "last seen 3 min ago" texts). */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}
