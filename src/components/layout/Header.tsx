import { Globe2, MapPin, RadioTower, Satellite, Settings, Volume2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { setAppView, useAppView, type AppView } from '../../hooks/use-app-view';
import { useObserverStore } from '../../stores/observer-store';
import { useStationAudioStore } from '../../stores/station-audio-store';
import { useStationStore } from '../../stores/station-store';
import { formatLatitude, formatLongitude } from '../../utils/format';
import { LocationSelector } from '../location/LocationSelector';
import { CatalogStatus } from '../satellite/CatalogStatus';
import { SatelliteSearch } from '../satellite/SatelliteSearch';
import { PHASE_LABEL, PhaseDot } from '../station/ConnectionBar';
import { ErrorBoundary } from './ErrorBoundary';
import { SettingsMenu } from './SettingsMenu';

type Drawer = 'location' | 'settings' | null;

/** Tracking (the dashboard) and Station (the Pi receiver) views. */
function ViewTabs({ view }: { view: AppView }) {
  const phase = useStationStore((s) => s.phase);
  const recording = useStationStore((s) => s.status?.recording != null);
  const listening = useStationAudioStore((s) => s.playback !== 'stopped');
  const tab = (v: AppView, label: string, Icon: typeof Globe2, extra?: ReactNode) => (
    <button
      type="button"
      onClick={() => setAppView(v)}
      aria-current={view === v ? 'page' : undefined}
      aria-label={label}
      className={`flex items-center gap-1.5 border px-2 py-1 text-[11px] ${view === v ? 'border-line-strong bg-panel-raised text-ink' : 'border-transparent text-muted hover:text-ink'}`}
    >
      <Icon className="size-3.5" aria-hidden />
      <span className="hidden sm:inline">{label}</span>
      {extra}
    </button>
  );
  return (
    <nav className="flex items-center gap-1" aria-label="Views">
      {tab('tracking', 'Tracking', Globe2)}
      {tab(
        'station',
        'Station',
        RadioTower,
        <span className="flex items-center gap-1" title={`Station: ${PHASE_LABEL[phase]}${recording ? ', recording' : ''}${listening ? ', playing audio' : ''}`}>
          <PhaseDot phase={phase} />
          {listening && <Volume2 className="size-3 text-accent" aria-hidden />}
          {recording && <span className="font-mono text-[9px] text-danger">REC</span>}
        </span>,
      )}
    </nav>
  );
}

export function Header() {
  const [drawer, setDrawer] = useState<Drawer>(null);
  const location = useObserverStore((s) => s.location);
  const view = useAppView();
  const toggle = (d: Exclude<Drawer, null>) => setDrawer((cur) => (cur === d ? null : d));

  return (
    <header className="relative z-20 flex h-11 shrink-0 items-center gap-4 border-b border-line bg-panel px-4">
      <div className="flex items-center gap-2">
        <Satellite className="size-4 text-accent" aria-hidden />
        <span className="font-mono text-[13px] font-semibold tracking-[0.2em]">SATTRACK</span>
      </div>
      <ViewTabs view={view} />
      <div className="min-w-0 flex-1">{view === 'tracking' && <SatelliteSearch />}</div>
      <CatalogStatus />
      <button
        type="button"
        onClick={() => toggle('location')}
        aria-expanded={drawer === 'location'}
        className={`flex items-center gap-2 border px-2 py-1 font-mono text-[11px] tabular hover:border-line-strong ${drawer === 'location' ? 'border-line-strong bg-panel-raised' : 'border-line'}`}
        title="Observer location"
      >
        <MapPin className={`size-3.5 ${location.source === 'default' ? 'text-warn' : 'text-accent'}`} aria-hidden />
        {formatLatitude(location.latitudeDeg, 2)} {formatLongitude(location.longitudeDeg, 2)}
      </button>
      <button
        type="button"
        onClick={() => toggle('settings')}
        aria-expanded={drawer === 'settings'}
        aria-label="Settings"
        className={`border p-1.5 hover:border-line-strong ${drawer === 'settings' ? 'border-line-strong bg-panel-raised' : 'border-line'}`}
      >
        <Settings className="size-3.5 text-muted" aria-hidden />
      </button>
      {drawer && (
        <div
          className={`absolute top-full right-4 mt-1 max-h-[calc(100vh-4rem)] overflow-y-auto border border-line-strong bg-panel-raised shadow-2xl shadow-black/50 ${drawer === 'settings' ? 'w-[380px]' : 'w-[360px]'}`}
        >
          <ErrorBoundary name={drawer === 'location' ? 'Location panel' : 'Settings'}>
            {drawer === 'location' ? <LocationSelector onClose={() => setDrawer(null)} /> : <SettingsMenu onClose={() => setDrawer(null)} />}
          </ErrorBoundary>
        </div>
      )}
    </header>
  );
}
