import { assetUrl } from './assets';

/** Register after load even if asynchronous startup has already missed that event. */
export function registerServiceWorker(signal?: AbortSignal): void {
  if (!('serviceWorker' in navigator)) return;
  const register = () => {
    if (signal?.aborted) return;
    void navigator.serviceWorker.register(assetUrl('sw.js'), {
      scope: assetUrl(''), updateViaCache: 'none',
    }).catch(error => console.warn('Offline cache registration unavailable:', error));
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true, signal });
}
