// Fade-in-only page transition. When the route changes the old DOM is
// replaced instantly (no exit animation = no blank/flashing frame), and
// the new page appears at opacity 0 then eases to 1 over ~160ms. Gives
// navigation a polished feel without the full-page "flash" that an
// AnimatePresence mode="wait" exit-then-enter cycle produces.
//
// We key on the pathname (dropping the querystring) so filter/sort tweaks
// don't retrigger the animation.

import { motion } from "framer-motion";
import { useLocation } from "wouter";

export default function PageTransition({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const key = location.split("?")[0];

  return (
    <motion.div
      key={key}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.16, ease: "easeOut" }}
      style={{ minHeight: "100%" }}
    >
      {children}
    </motion.div>
  );
}
