'use client';
import { useEffect } from 'react';

// Registers the app shell worker in production only, so `next dev` never serves
// stale bundles. The worker itself never caches API responses or private pages.
export function ServiceWorker() {
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production' || !('serviceWorker' in navigator)) return;
    const register = () => { navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => { /* The app keeps working without the worker. */ }); };
    if (document.readyState === 'complete') register(); else window.addEventListener('load', register, { once: true });
  }, []);
  return null;
}
