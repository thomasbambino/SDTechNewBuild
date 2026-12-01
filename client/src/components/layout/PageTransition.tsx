// Passthrough. Previously animated route changes with a crossfade but the
// AnimatePresence/mode="wait" cycle made navigation read as a full-page
// flash. Hard cuts between pages feel cleaner and that's what most
// production sites do, so we no-op here. Kept as a component (rather than
// deleting it) so callers can adopt a different transition strategy later
// without touching every site.

export default function PageTransition({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
