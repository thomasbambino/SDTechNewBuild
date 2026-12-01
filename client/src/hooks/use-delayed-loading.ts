// Loading-state helpers used to make skeletons feel intentional rather
// than flickery.
//
// useMinimumLoading(loading, minMs?)
//   Returns true until BOTH conditions hold:
//     - at least `minMs` has elapsed since the component mounted
//     - the real `loading` flag is false
//   Use this when you WANT the skeleton to be visible for a beat even if
//   data is already in cache — gives every page navigation a consistent,
//   smooth "loading → content" feel rather than an instant snap.
//
// useDelayedLoading(loading, delayMs?, minVisibleMs?)
//   Kept for callers that actually want to SKIP the skeleton on fast
//   responses (e.g. the ProtectedRoute auth gate — showing a skeleton
//   during an instant session-cookie check would feel wrong). Flips to
//   true only after `delayMs` with `loading` still true, then holds for
//   at least `minVisibleMs` once shown.

import { useEffect, useRef, useState } from "react";

const DEFAULT_MIN_MS = 500;

export function useMinimumLoading(loading: boolean, minMs = DEFAULT_MIN_MS): boolean {
  const mountedAt = useRef<number>(Date.now());
  const [minElapsed, setMinElapsed] = useState(false);

  useEffect(() => {
    const elapsed = Date.now() - mountedAt.current;
    const remaining = Math.max(0, minMs - elapsed);
    if (remaining === 0) {
      setMinElapsed(true);
      return;
    }
    const timer = setTimeout(() => setMinElapsed(true), remaining);
    return () => clearTimeout(timer);
  }, [minMs]);

  return loading || !minElapsed;
}

export function useDelayedLoading(
  loading: boolean,
  delayMs = 300,
  minVisibleMs = 300,
): boolean {
  const [pending, setPending] = useState(false);
  const showAt = useRef<number | null>(null);

  useEffect(() => {
    let showTimer: ReturnType<typeof setTimeout> | null = null;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;

    if (loading) {
      showTimer = setTimeout(() => {
        showAt.current = Date.now();
        setPending(true);
      }, delayMs);
    } else if (pending) {
      const shownFor = showAt.current ? Date.now() - showAt.current : 0;
      const remaining = Math.max(0, minVisibleMs - shownFor);
      hideTimer = setTimeout(() => {
        setPending(false);
        showAt.current = null;
      }, remaining);
    }

    return () => {
      if (showTimer) clearTimeout(showTimer);
      if (hideTimer) clearTimeout(hideTimer);
    };
  }, [loading, delayMs, minVisibleMs, pending]);

  return pending;
}
