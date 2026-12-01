// Content-area skeleton for the public home page. Deliberately does NOT
// render a header — the real header renders immediately above this and
// the loading beat is scoped to the hero + section stack only.

import { Skeleton } from "@/components/ui/skeleton";

export default function PublicHomeContentSkeleton() {
  return (
    <main>
      {/* Hero */}
      <section className="mx-auto grid max-w-6xl items-center gap-10 px-4 py-14 sm:px-6 md:py-20 lg:grid-cols-[1.05fr_1fr] lg:gap-14">
        <div className="flex flex-col gap-6">
          <Skeleton className="h-4 w-32" />
          <div className="space-y-3">
            <Skeleton className="h-12 sm:h-14 w-full" />
            <Skeleton className="h-12 sm:h-14 w-5/6" />
          </div>
          <div className="space-y-2">
            <Skeleton className="h-5 w-full" />
            <Skeleton className="h-5 w-3/4" />
          </div>
          <div className="flex gap-3 pt-2">
            <Skeleton className="h-11 w-36 rounded-md" />
            <Skeleton className="h-11 w-32 rounded-md" />
          </div>
        </div>
        <Skeleton className="h-64 sm:h-80 w-full rounded-2xl" />
      </section>

      {/* Work strip */}
      <section className="border-t border-border bg-card/60">
        <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
          <Skeleton className="h-8 w-48 mb-8" />
          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="rounded-xl border bg-card p-4 space-y-3">
                <Skeleton className="h-40 w-full rounded-lg" />
                <Skeleton className="h-5 w-3/4" />
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-5/6" />
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Services */}
      <section className="border-t border-border">
        <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
          <Skeleton className="h-8 w-56 mb-8" />
          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="rounded-xl border bg-card p-5 space-y-3">
                <Skeleton className="h-10 w-10 rounded-md" />
                <Skeleton className="h-5 w-3/4" />
                <div className="space-y-2 pt-1">
                  <Skeleton className="h-3 w-full" />
                  <Skeleton className="h-3 w-5/6" />
                  <Skeleton className="h-3 w-4/5" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>
    </main>
  );
}
