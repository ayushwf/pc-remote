import type { DeviceDto } from '@pc-remote/shared';
import { useMemo } from 'react';
import { Link } from 'react-router';
import { ErrorMessage, LiveIndicator, Spinner, StatusDot, TopBar } from '../components/common.tsx';
import { Icon } from '../components/Icon.tsx';
import { deviceStatusText, formatPercent, platformLabel } from '../lib/format.ts';
import { useNow, useStore } from '../state/app.tsx';

function DeviceCard({ device, now }: { device: DeviceDto; now: number }) {
  const stats = device.online ? device.stats : null;
  return (
    <Link to={`/devices/${device.id}`} className="device-card" aria-label={`${device.name}, ${device.online ? 'online' : 'offline'}`}>
      <StatusDot online={device.online} paused={device.paused} />
      <div className="device-card-body">
        <div className="device-card-title">
          <strong>{device.name}</strong>
          {device.paused ? <span className="badge warn">Paused</span> : null}
          {device.dryRun ? <span className="badge info">Dry run</span> : null}
        </div>
        <p className="muted small">
          {platformLabel(device.platform)} · {deviceStatusText(device, now)}
        </p>
        {stats ? (
          <p className="muted small">
            CPU {formatPercent(stats.cpuPercent)} · RAM {formatPercent(stats.memoryPercent)}
            {stats.battery ? ` · Battery ${formatPercent(stats.battery.percent)}` : ''}
          </p>
        ) : null}
      </div>
      <span className="chevron" aria-hidden="true">
        ›
      </span>
    </Link>
  );
}

function EmptyState() {
  return (
    <section className="card empty">
      <div className="empty-icon">
        <Icon name="qr" size={40} />
      </div>
      <h2>Pair a PC</h2>
      <ol className="steps">
        <li>Install PC Remote on your computer and sign in with this account.</li>
        <li>The PC shows a QR code and a 6-digit code.</li>
        <li>Scan the QR code or type the code on the next screen.</li>
      </ol>
      <Link to="/pair" className="btn primary wide">
        Pair a PC
      </Link>
    </section>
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

  return (
    <>
      <TopBar
        title="My PCs"
        actions={
          <>
            <LiveIndicator live={live} />
            <Link to="/settings" className="icon-btn" aria-label="Settings">
              <Icon name="settings" />
            </Link>
          </>
        }
      />
      <main className="page">
        {!loaded && !loadError ? (
          <div className="center-block">
            <Spinner label="Loading your PCs" />
          </div>
        ) : null}
        {!loaded && loadError ? <ErrorMessage>{loadError}</ErrorMessage> : null}
        {loaded && devices.length === 0 ? <EmptyState /> : null}
        {devices.length > 0 ? (
          <>
            <ul className="device-list">
              {devices.map((device) => (
                <li key={device.id}>
                  <DeviceCard device={device} now={now} />
                </li>
              ))}
            </ul>
            <Link to="/pair" className="btn secondary wide">
              <Icon name="plus" size={18} /> Pair another PC
            </Link>
          </>
        ) : null}
      </main>
    </>
  );
}
