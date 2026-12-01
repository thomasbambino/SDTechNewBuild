// Very subtle crossfade between routes — just a quick opacity ease, no
// motion or blur. The point is to take the edge off hard DOM swaps, not
// to call attention to itself. Query-string changes don't re-trigger.

import { AnimatePresence, motion } from "framer-motion";
import { useLocation } from "wouter";

export default function PageTransition({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const key = location.split("?")[0];

  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={key}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.14, ease: "easeOut" }}
        style={{ minHeight: "100%" }}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}
