// Full-page skeleton that mirrors the AppLayout structure (header bar + left
// sidebar + content area). Used while auth / role / initial route data are
// resolving so the user never sees a blank page with a floating spinner.
//
// Deliberately generic — doesn't know whether the final page is admin or
// client — so we keep the sidebar as neutral skeleton lines rather than
// trying to pre-render real nav items.

import { Skeleton } from "@/components/ui/skeleton";

export default function LoadingShell() {
  return (
    <div className="h-screen flex flex-col overflow-hidden bg-background">
      {/* Top bar */}
      <div className="h-16 border-b bg-card flex items-center justify-between px-4 sm:px-6">
        <div className="flex items-center gap-3">
          <Skeleton className="h-9 w-9 rounded-md lg:hidden" />
          <Skeleton className="h-8 w-8 rounded-md" />
          <Skeleton className="h-5 w-32" />
        </div>
        <div className="flex items-center gap-2">
          <Skeleton className="h-9 w-9 rounded-full" />
          <Skeleton className="h-8 w-20 rounded-md hidden sm:block" />
        </div>
      </div>

      <div className="flex-1 flex overflow-hidden">
        {/* Sidebar (desktop only — mobile sidebar is a drawer) */}
        <aside className="hidden lg:flex w-64 border-r bg-card flex-col p-4 gap-2">
          <Skeleton className="h-4 w-20 mt-2 mb-1" />
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={`main-${i}`} className="h-9 w-full rounded-md" />
          ))}
          <Skeleton className="h-4 w-20 mt-6 mb-1" />
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={`sub-${i}`} className="h-9 w-full rounded-md" />
          ))}
        </aside>

        {/* Content */}
        <main className="flex-1 overflow-y-auto">
          <div className="mx-auto max-w-[1200px] px-4 py-7 sm:px-6 lg:px-8 space-y-6">
            <div className="space-y-2">
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-9 w-64" />
              <Skeleton className="h-4 w-80" />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="rounded-lg border bg-card p-5 space-y-3">
                  <div className="flex items-center gap-3">
                    <Skeleton className="h-10 w-10 rounded-md" />
                    <div className="flex-1 space-y-2">
                      <Skeleton className="h-4 w-2/3" />
                      <Skeleton className="h-3 w-1/2" />
                    </div>
                  </div>
                  <Skeleton className="h-3 w-full" />
                  <Skeleton className="h-3 w-5/6" />
                </div>
              ))}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
