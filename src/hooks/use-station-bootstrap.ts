import { useEffect } from 'react';
import { useStationStore } from '../stores/station-store';

/**
 * Reconnects to the Pi station on page load if the user was connected last
 * time (Connect sets `autoConnect`, Disconnect clears it). Mount once, at the
 * app root, so the connection status shows in every view.
 */
export function useStationBootstrap(): void {
  useEffect(() => {
    const { connection, phase, connect } = useStationStore.getState();
    if (connection.autoConnect && connection.host && phase === 'idle') connect();
  }, []);
}
