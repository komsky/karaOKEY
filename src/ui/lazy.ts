/**
 * Code-split screens. The library is the only screen in the startup bundle; everything else is a
 * React.lazy chunk that is prefetched once the app is idle (so opening a screen is still instant),
 * or loaded on demand. The Suspense fallback is `ScreenLoading` (ui/ScreenLoading.tsx).
 */
import { lazy, type ComponentType, type LazyExoticComponent } from "react";

type Loader = () => Promise<unknown>;
const prefetchers: Loader[] = [];

type LazyOf<C> = C extends ComponentType<infer P> ? LazyExoticComponent<ComponentType<P>> & { preload(): Promise<unknown> } : never;

/**
 * React.lazy for a named export; `prefetch` = true queues the chunk for the idle prefetch.
 * `.preload()` starts loading now (e.g. when the song sheet opens, for the editor). Once the chunk
 * is in, the first render does not suspend at all: the factory hands React an already-settled
 * thenable, so no fallback frame and no keypress lands between route change and screen mount.
 */
export function lazyScreen<M, K extends keyof M>(load: () => Promise<M>, key: K, prefetch = true): LazyOf<M[K]> {
  let p: Promise<M> | undefined;
  let mod: M | undefined;
  const once = () =>
    (p ??= load().then(
      (m) => (mod = m),
      (e) => {
        p = undefined; // a failed chunk load can be retried
        throw e;
      },
    ));
  if (prefetch) prefetchers.push(once);
  const C = lazy(() => {
    type Mod = { default: ComponentType<unknown> };
    if (mod) {
      const m = { default: mod[key] as ComponentType<unknown> };
      // settled thenable: React's lazy init sees it resolve synchronously
      return { then: (ok: (v: Mod) => void) => ok(m) } as unknown as Promise<Mod>;
    }
    return once().then((m) => ({ default: m[key] as ComponentType<unknown> }));
  });
  return Object.assign(C, { preload: once }) as unknown as LazyOf<M[K]>;
}

let prefetched = false;
/** load the queued screen chunks in the background (idle time, one at a time) */
export function prefetchScreens(): () => void {
  if (prefetched || typeof window === "undefined") return () => undefined;
  let cancelled = false;
  const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
  const idle = (cb: () => void) => (w.requestIdleCallback ? w.requestIdleCallback(cb, { timeout: 2000 }) : setTimeout(cb, 200));
  const start = setTimeout(() => {
    prefetched = true;
    let i = 0;
    const next = () => {
      if (cancelled || i >= prefetchers.length) return;
      const load = prefetchers[i++];
      idle(() => void load().then(next, next));
    };
    next();
  }, 1200);
  return () => {
    cancelled = true;
    clearTimeout(start);
  };
}
