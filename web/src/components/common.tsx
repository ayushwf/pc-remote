import type { CommandStatus, Platform } from '@pc-remote/shared';
import { Apple, ChevronLeft, Moon, Sun, Terminal } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { Link } from 'react-router';
import { STATUS_LABEL } from '../lib/format.ts';
import { useTheme } from '../lib/theme.ts';

/** The app mark: a gradient tile with a power glyph (matches the app and PWA icons). */
export function BrandMark({ size = 40 }: { size?: number }) {
  const id = `bm${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  return (
    <svg className="brand-mark" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}-bg`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#2563eb" />
          <stop offset="0.55" stopColor="#5a4bff" />
          <stop offset="1" stopColor="#8b3dff" />
        </linearGradient>
        <radialGradient id={`${id}-shine`} cx="0.3" cy="0.15" r="0.9">
          <stop offset="0" stopColor="#fff" stopOpacity="0.35" />
          <stop offset="0.6" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect width="64" height="64" rx="18" fill={`url(#${id}-bg)`} />
      <rect width="64" height="64" rx="18" fill={`url(#${id}-shine)`} />
      <path
        d="M32 15v15M21.4 21.6a15 15 0 1 0 21.2 0"
        fill="none"
        stroke="#fff"
        strokeWidth="5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function WindowsGlyph({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M3 5.4 10.4 4.3v7.2H3zM11.4 4.2 21 2.8v8.7h-9.6zM3 12.5h7.4v7.2L3 18.6zM11.4 12.5H21v8.7l-9.6-1.4z" />
    </svg>
  );
}

/** Operating system icon for a PC. */
export function OsIcon({ platform, size = 24 }: { platform: Platform; size?: number }) {
  if (platform === 'win32') return <WindowsGlyph size={size} />;
  if (platform === 'darwin') return <Apple size={size} aria-hidden="true" />;
  return <Terminal size={size} aria-hidden="true" />;
}

export function StatusDot({ online, paused = false }: { online: boolean; paused?: boolean }) {
  const tone = !online ? 'offline' : paused ? 'paused' : 'online';
  return <span className={`dot ${tone}`} aria-hidden="true" />;
}

/** "Online" with a live pulse, "Paused" or "Offline". */
export function StatusPill({ online, paused = false, children }: { online: boolean; paused?: boolean; children?: ReactNode }) {
  const tone = !online ? 'offline' : paused ? 'paused' : 'online';
  return (
    <span className={`pill ${tone}`}>
      <StatusDot online={online} paused={paused} />
      {children ?? (!online ? 'Offline' : paused ? 'Paused' : 'Online')}
    </span>
  );
}

export function CommandStatusBadge({ status }: { status: CommandStatus }) {
  return <span className={`badge status-${status}`}>{STATUS_LABEL[status]}</span>;
}

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return <span className="spinner" role="status" aria-label={label} />;
}

export function Skeleton({ width = '100%', height = 14, radius }: { width?: number | string; height?: number; radius?: number }) {
  return <span className="skeleton" style={{ width, height, ...(radius !== undefined ? { borderRadius: radius } : {}) }} />;
}

/** Placeholder cards while a list loads. */
export function SkeletonCards({ count = 2, label }: { count?: number; label: string }) {
  return (
    <div className="stack" role="status" aria-label={label}>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="skeleton-card" aria-hidden="true">
          <Skeleton width={52} height={52} radius={16} />
          <div className="skeleton-lines">
            <Skeleton width="55%" height={15} />
            <Skeleton width="80%" height={12} />
          </div>
        </div>
      ))}
    </div>
  );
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
      <div className="topbar-inner">
        {back ? (
          <Link to={back} className="icon-btn" aria-label="Back" data-haptic>
            <ChevronLeft size={22} aria-hidden="true" />
          </Link>
        ) : (
          <BrandMark size={34} />
        )}
        <h1 className="topbar-title">{title}</h1>
        <div className="topbar-actions">{actions}</div>
      </div>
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

export function ThemeToggle() {
  const [theme, , toggle] = useTheme();
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button type="button" className="icon-btn" onClick={toggle} aria-label={`Switch to ${next} theme`} title={`Switch to ${next} theme`} data-haptic>
      {theme === 'dark' ? <Sun size={20} aria-hidden="true" /> : <Moon size={20} aria-hidden="true" />}
    </button>
  );
}

/** A titled group of controls on the device screen. */
export function Section({
  icon,
  title,
  aside,
  className = '',
  children,
}: {
  icon: ReactNode;
  title: string;
  aside?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section className={`card ${className}`} aria-labelledby={headingId}>
      <div className="section-head">
        <span className="section-icon" aria-hidden="true">
          {icon}
        </span>
        <h2 id={headingId}>{title}</h2>
        {aside ? <span className="section-aside">{aside}</span> : null}
      </div>
      {children}
    </section>
  );
}

export function EmptyState({ icon, title, children, action }: { icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <section className="card empty">
      <div className="empty-art" aria-hidden="true">
        {icon}
      </div>
      <h2>{title}</h2>
      {children}
      {action}
    </section>
  );
}
