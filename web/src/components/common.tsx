import type { CommandStatus } from '@pc-remote/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { STATUS_LABEL } from '../lib/format.ts';

export function StatusDot({ online, paused = false }: { online: boolean; paused?: boolean }) {
  const tone = !online ? 'offline' : paused ? 'paused' : 'online';
  return <span className={`dot ${tone}`} aria-hidden="true" />;
}

export function CommandStatusBadge({ status }: { status: CommandStatus }) {
  return <span className={`badge status-${status}`}>{STATUS_LABEL[status]}</span>;
}

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return <span className="spinner" role="status" aria-label={label} />;
}

export function ErrorMessage({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p className="error" role="alert">
      {children}
    </p>
  );
}

export function TopBar({ title, back, actions }: { title: ReactNode; back?: string; actions?: ReactNode }) {
  return (
    <header className="topbar">
      {back ? (
        <Link to={back} className="icon-btn" aria-label="Back">
          ‹
        </Link>
      ) : (
        <img src="/favicon.svg" alt="" className="topbar-logo" />
      )}
      <h1 className="topbar-title">{title}</h1>
      <div className="topbar-actions">{actions}</div>
    </header>
  );
}

export function LiveIndicator({ live }: { live: boolean }) {
  return (
    <span className={`live ${live ? 'on' : 'off'}`} title={live ? 'Live updates connected' : 'Reconnecting…'}>
      <span className="live-dot" aria-hidden="true" />
      <span className="sr-only">{live ? 'Live updates connected' : 'Reconnecting'}</span>
    </span>
  );
}
