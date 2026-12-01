import { Dashboard } from './components/layout/Dashboard';
import { ErrorBoundary } from './components/layout/ErrorBoundary';
import { Header } from './components/layout/Header';
import { NoticeBar } from './components/layout/NoticeBar';
import { TimeControls } from './components/layout/TimeControls';
import { StationView } from './components/station/StationView';
import { useAppView } from './hooks/use-app-view';
import { useCatalogBootstrap } from './hooks/use-catalog-bootstrap';
import { useStationBootstrap } from './hooks/use-station-bootstrap';

export default function App() {
  useCatalogBootstrap();
  useStationBootstrap();
  const view = useAppView();
  return (
    <div className="flex min-h-full flex-col">
      <Header />
      {view === 'tracking' && <TimeControls />}
      <NoticeBar />
      {view === 'tracking' ? (
        <Dashboard />
      ) : (
        <ErrorBoundary name="Station">
          <StationView />
        </ErrorBoundary>
      )}
    </div>
  );
}
