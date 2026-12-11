import type { DeviceDto } from '@pc-remote/shared';
import { ChevronRight, Plus, QrCode, Settings } from 'lucide-react';
import { useMemo } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorMessage, LiveIndicator, OsIcon, SkeletonCards, StatusDot, ThemeToggle, TopBar } from '../components/common.tsx';
import { deviceStatusText, formatPercent, platformLabel } from '../lib/format.ts';
import { useNow, useStore } from '../state/app.tsx';

function level(percent: number | null | undefined): 'low' | 'mid' | 'high' {
  const value = percent ?? 0;
  return value >= 90 ? 'high' : value >= 70 ? 'mid' : 'low';
}

function MiniBar({ percent, label, tone }: { percent: number | null | undefined; label: string; tone?: 'low' | 'mid' | 'high' }) {
  const value = Math.max(0, Math.min(100, percent ?? 0));
  return (
    <span className="bar" title={`${label} ${formatPercent(percent)}`}>
      <span className={`bar-fill ${tone ?? level(percent)}`} style={{ width: `${value}%` }} />
    </span>
  );
}

function DeviceCard({ device, now }: { device: DeviceDto; now: number }) {
  const stats = device.online ? device.stats : null;
  return (
    <Link
      to={`/devices/${device.id}`}
      className="device-card"
      aria-label={`${device.name}, ${device.online ? 'online' : 'offline'}`}
      data-haptic
    >
      <span className="os-badge">
        <OsIcon platform={device.platform} size={24} />
        <StatusDot online={device.online} paused={device.paused} />
      </span>
      <div className="device-card-body">
        <div className="device-card-title">
          <strong>{device.name}</strong>
          {device.paused ? <span className="badge warn">Paused</span> : null}
          {device.dryRun ? <span className="badge info">Dry run</span> : null}
        </div>
        <p className="meta">
          {platformLabel(device.platform)} · {deviceStatusText(device, now)}
        </p>
        {stats ? (
          <>
            <p className="stats-line">
              CPU {formatPercent(stats.cpuPercent)} · RAM {formatPercent(stats.memoryPercent)}
              {stats.battery ? ` · Battery ${formatPercent(stats.battery.percent)}` : ''}
            </p>
            <div className="mini-bars" aria-hidden="true">
              <MiniBar percent={stats.cpuPercent} label="CPU" />
              <MiniBar percent={stats.memoryPercent} label="RAM" />
              {stats.battery ? (
                <MiniBar
                  percent={stats.battery.percent}
                  label="Battery"
                  tone={stats.battery.percent <= 15 && !stats.battery.charging ? 'high' : 'low'}
                />
              ) : (
                <span />
              )}
            </div>
          </>
        ) : null}
      </div>
      <ChevronRight size={20} className="chevron" aria-hidden="true" />
    </Link>
  );
}

function PairEmptyState() {
  return (
    <EmptyState
      icon={<QrCode size={40} />}
      title="Pair a PC"
      action={
        <Link to="/pair" className="btn primary wide" data-haptic>
          Pair a PC
        </Link>
      }
    >
      <ol className="steps">
        <li>Install PC Remote on your computer and sign in with this account.</li>
        <li>The PC shows a QR code and a 6-digit code.</li>
        <li>Scan the QR code or type the code on the next screen.</li>
      </ol>
    </EmptyState>
  );
}

export function DashboardPage() {
  const deviceMap = useStore((s) => s.devices);
  const loaded = useStore((s) => s.devicesLoaded);
  const loadError = useStore((s) => s.loadError);
  const live = useStore((s) => s.live);
  const now = useNow();
  const devices = useMemo(
    () =>
      Object.values(deviceMap).sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
    [deviceMap],
  );
  const onlineCount = devices.filter((device) => device.online).length;

  return (
    <>
      <TopBar
        title="My PCs"
        actions={
          <>
            <LiveIndicator live={live} />
            <ThemeToggle />
            <Link to="/settings" className="icon-btn" aria-label="Settings" data-haptic>
              <Settings size={20} aria-hidden="true" />
            </Link>
          </>
        }
      />
      <main className="page">
        {devices.length > 0 ? (
          <div className="dashboard-hero">
            <div>
              <p className="muted small">
                {onlineCount} of {devices.length} online
              </p>
            </div>
          </div>
        ) : null}
        {!loaded && !loadError ? <SkeletonCards count={2} label="Loading your PCs" /> : null}
        {!loaded && loadError ? <ErrorMessage>{loadError}</ErrorMessage> : null}
        {loaded && devices.length === 0 ? <PairEmptyState /> : null}
        {devices.length > 0 ? (
          <>
            <ul className="device-list">
              {devices.map((device) => (
                <li key={device.id}>
                  <DeviceCard device={device} now={now} />
                </li>
              ))}
            </ul>
            <Link to="/pair" className="btn secondary wide" data-haptic>
              <Plus size={18} aria-hidden="true" /> Pair another PC
            </Link>
          </>
        ) : null}
      </main>
    </>
  );
}
