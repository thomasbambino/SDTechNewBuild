// Reusable entrance animations for skeleton → content swaps.
//
// <Reveal> wraps a single element and fades + slides it up when it first
// mounts (no exit animation, no re-trigger on prop changes).
//
// <RevealStagger> wraps a list of <RevealItem> children and reveals them
// one after another with a configurable delay, producing the polished
// "contents cascade in" effect most modern sites use after a loading
// skeleton clears.
//
// All animations respect prefers-reduced-motion — users who've asked the
// OS to minimize motion see content appear instantly instead.

import { motion, useReducedMotion, type Variants } from "framer-motion";
import { type ReactNode } from "react";

const ITEM_VARIANTS: Variants = {
  hidden: { opacity: 0, y: 14 },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.42, ease: [0.22, 1, 0.36, 1] },
  },
};

const REDUCED_VARIANTS: Variants = {
  hidden: { opacity: 1, y: 0 },
  visible: { opacity: 1, y: 0 },
};

interface RevealProps {
  children: ReactNode;
  delay?: number;
  className?: string;
}

export function Reveal({ children, delay = 0, className }: RevealProps) {
  const reduced = useReducedMotion();
  const variants = reduced ? REDUCED_VARIANTS : ITEM_VARIANTS;
  return (
    <motion.div
      className={className}
      initial="hidden"
      animate="visible"
      variants={variants}
      transition={reduced ? undefined : { duration: 0.42, ease: [0.22, 1, 0.36, 1], delay }}
    >
      {children}
    </motion.div>
  );
}

interface RevealStaggerProps {
  children: ReactNode;
  staggerMs?: number;
  className?: string;
  // As?: optional element to render as the container (default: div).
  // Useful when the container needs to be a <main>, <section>, etc.
  as?: "div" | "main" | "section" | "ul" | "ol";
}

export function RevealStagger({
  children,
  staggerMs = 80,
  className,
  as = "div",
}: RevealStaggerProps) {
  const reduced = useReducedMotion();
  const containerVariants: Variants = reduced
    ? REDUCED_VARIANTS
    : {
        hidden: {},
        visible: {
          transition: { staggerChildren: staggerMs / 1000, delayChildren: 0.04 },
        },
      };

  const Tag = (motion as any)[as];
  return (
    <Tag
      className={className}
      initial="hidden"
      animate="visible"
      variants={containerVariants}
    >
      {children}
    </Tag>
  );
}

export function RevealItem({ children, className }: { children: ReactNode; className?: string }) {
  const reduced = useReducedMotion();
  return (
    <motion.div
      className={className}
      variants={reduced ? REDUCED_VARIANTS : ITEM_VARIANTS}
    >
      {children}
    </motion.div>
  );
}
