// Page-level crossfade used by AppLayout. Each location swap fades the
// outgoing page out and the incoming page in with a tiny upward motion,
// giving the app a cohesive, polished feel — no hard content snap on
// navigation.
//
// We split the URL on "?" when computing the AnimatePresence key so
// query-string changes (filters, pagination) don't trigger a full-page
// retransition. The scope is just the main content area; header/sidebar
// stay put.

import { AnimatePresence, motion } from "framer-motion";
import { useLocation } from "wouter";

const variants = {
  initial: { opacity: 0, y: 10, filter: "blur(4px)" },
  enter:   { opacity: 1, y: 0,  filter: "blur(0px)" },
  exit:    { opacity: 0, y: -6, filter: "blur(2px)" },
};

export default function PageTransition({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const key = location.split("?")[0];

  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={key}
        variants={variants}
        initial="initial"
        animate="enter"
        exit="exit"
        transition={{
          duration: 0.28,
          ease: [0.22, 1, 0.36, 1], // smooth ease-out cubic-bezier
        }}
        style={{ minHeight: "100%" }}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}
