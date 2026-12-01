// useDelayedLoading(loading, delayMs?)
//
// Mirrors `loading` but holds a grace period before flipping from false → true.
// If `loading` returns to false before the delay elapses, the hook never
// reports true. Use this to gate skeleton rendering so fast responses
// (cache hits, sub-300ms network) don't produce a jarring skeleton flash.
//
//   const pending = useDelayedLoading(isLoading);
//   if (pending) return <Skeleton …/>;
//
// When you need a minimum visible duration too (e.g. keep skeleton on screen
// for at least 300ms once shown so it doesn't flicker out), pass minVisibleMs.

import { useEffect, useRef, useState } from "react";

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
      // Schedule the flip to visible. If `loading` flips back before this
      // fires, the timer is cancelled below in cleanup and we never render
      // the skeleton.
      showTimer = setTimeout(() => {
        showAt.current = Date.now();
        setPending(true);
      }, delayMs);
    } else if (pending) {
      // We were showing the skeleton — don't let it blink out if we only
      // showed it for a moment.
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
