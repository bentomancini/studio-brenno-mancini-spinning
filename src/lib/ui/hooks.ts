'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';

// A refresh after a change must not reuse a request that started before the change.
export function revalidateStudio() { inflight.clear(); window.dispatchEvent(new Event('studio:refresh')); }

// Memory-only stale-while-revalidate cache: revisiting a screen paints the last
// known data at once while a fresh request runs. It is scoped to one actor and
// never persisted, so private data does not survive a reload or a logout.
const MAX_CACHED = 40;
const inflight = new Map<string, Promise<unknown>>();
const resourceCache = new Map<string, unknown>();
let cacheOwner: string | null = null;
export function scopeResourceCache(owner: string | null) { if (owner !== cacheOwner) { resourceCache.clear(); inflight.clear(); cacheOwner = owner; } }
export function clearResourceCache() { resourceCache.clear(); inflight.clear(); }
function remember(path: string, data: unknown) {
  if (!cacheOwner) return;
  resourceCache.delete(path); resourceCache.set(path, data);
  if (resourceCache.size > MAX_CACHED) resourceCache.delete(resourceCache.keys().next().value!);
}
// `focus` and `visibilitychange` fire together when the user returns to the tab
// or app; events closer than this are one return and trigger one refresh.
const RETURN_EVENT_GAP = 600;
// Two components asking for the same path at the same time (e.g. "me" by the terms strip
// and by the page) share one request instead of hitting the server twice. The shared
// request keeps its own 20 s timeout; a caller that unmounts simply ignores the result.
const defaultLoader = <T,>(path: string, signal: AbortSignal) => {
  const pending = inflight.get(path);
  if (pending) return pending as Promise<T>;
  const request = api<T>(path, { signal: AbortSignal.timeout(20000) }).finally(() => { if (inflight.get(path) === request) inflight.delete(path); });
  inflight.set(path, request);
  void signal;
  return request;
};

export function useResource<T>(path: string | null, customLoader?: (path: string, signal: AbortSignal) => Promise<T>) {
  // Custom loaders may return another shape for the same path (e.g. allPages),
  // so only the default API loader shares the cache.
  const cacheable = !customLoader; const loader = customLoader ?? defaultLoader<T>;
  const cached = (key: string | null) => cacheable && key && cacheOwner ? resourceCache.get(key) as T | undefined : undefined;
  const [state, setState] = useState<{ path: string | null; data?: T; error?: unknown; loading: boolean }>(() => ({ path, data: cached(path), loading: true }));
  const lastReturn = useRef(0);
  const [revision, setRevision] = useState(0);
  const mounted = useRef(true);
  const load = useRef(loader); load.current = loader;
  const reload = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!path) return;
    // No AbortSignal.any here: iPhones before iOS 17.4 do not have it and no screen would load.
    let ignored = false; const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 20000);
    setState(previous => ({ path, data: previous.path === path ? previous.data : cached(path), loading: true }));
    load.current(path, controller.signal).then(data => {
      if (!ignored && mounted.current) { if (cacheable) remember(path, data); setState({ path, data, loading: false }); }
    }).catch(error => { if (!ignored && mounted.current) setState(previous => ({ path, data: previous.data, error, loading: false })); }).finally(() => clearTimeout(timer));
    return () => { ignored = true; clearTimeout(timer); controller.abort(); };
  }, [path, revision]);
  useEffect(() => {
    const returned = () => { if (document.visibilityState !== 'visible') return; const now = Date.now(); if (now - lastReturn.current > RETURN_EVENT_GAP) reload(); lastReturn.current = now; };
    window.addEventListener('focus', returned); window.addEventListener('online', reload); window.addEventListener('studio:refresh', reload); document.addEventListener('visibilitychange', returned);
    return () => { window.removeEventListener('focus', returned); window.removeEventListener('online', reload); window.removeEventListener('studio:refresh', reload); document.removeEventListener('visibilitychange', returned); };
  }, [reload]);
  return { ...(state.path === path ? state : { data: undefined, error: undefined, loading: true }), reload };
}
// True once every request has answered (data or error), and stays true: screens wait for it
// before showing buttons that a late block above would push away from the person's finger.
export function useSettled(...resources: { data?: unknown; error?: unknown }[]) {
  const [settled, setSettled] = useState(false);
  const now = settled || resources.every(resource => resource.data !== undefined || resource.error !== undefined);
  if (now && !settled) setSettled(true);
  return now;
}
export async function allPages<T>(path: string, signal?: AbortSignal): Promise<T[]> {
  const items: T[] = [];
  for (let offset = 0; offset <= 100000; offset += 100) {
    const page = await api<{ items: T[] }>(`${path}${path.includes('?') ? '&' : '?'}limit=100&offset=${offset}`, { signal });
    items.push(...page.items); if (page.items.length < 100) break;
  }
  return items;
}

export function useUnsavedChanges(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    const navigate = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = (event.target as Element).closest<HTMLAnchorElement>('a[href]');
      if (!link || link.target === '_blank' || link.hasAttribute('download')) return;
      const destination = new URL(link.href, location.href);
      if (destination.pathname === location.pathname && destination.search === location.search) return;
      if (!window.confirm('Você tem alterações não salvas. Deseja descartá-las e sair desta página?')) { event.preventDefault(); event.stopImmediatePropagation(); }
    };
    window.addEventListener('beforeunload', beforeUnload); document.addEventListener('click', navigate, true);
    return () => { window.removeEventListener('beforeunload', beforeUnload); document.removeEventListener('click', navigate, true); };
  }, [dirty]);
}
