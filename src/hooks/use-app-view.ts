import { useSyncExternalStore } from 'react';

/** Top-level views. `#station` in the URL opens the Station view, so it survives a reload. */
export type AppView = 'tracking' | 'station';

const viewFromHash = (): AppView => (globalThis.location?.hash === '#station' ? 'station' : 'tracking');

function subscribe(listener: () => void): () => void {
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
}

export function useAppView(): AppView {
  return useSyncExternalStore(subscribe, viewFromHash, () => 'tracking');
}

export function setAppView(view: AppView): void {
  if (view === viewFromHash()) return;
  if (view === 'station') window.location.hash = 'station';
  else history.replaceState(null, '', window.location.pathname + window.location.search);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}
