import { Fragment } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { format } from "date-fns";
import AppLayout from "@/components/layout/AppLayout";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ArrowLeft, Printer, Check } from "lucide-react";
import type { ClientDashboardData, TimelinePost } from "./dashboard";
import type { TaskRow } from "@/components/dashboard/TaskList";
import { projectStatusMeta } from "@/components/dashboard/ProjectStatus";
import { formatCurrency } from "@/components/dashboard/InvoicesTable";
import PostBody from "@/components/dashboard/PostBody";
import { CATEGORY_LABELS, warrantyStatus, type Asset } from "./assets";
import { parseNoteFields, noteCategoryLabel, type NoteData } from "@/components/dashboard/NoteCard";

/**
 * Printable project report: project summaries, checklists and the work log
 * with photos, on one long page. App chrome is hidden in print via the
 * @media print block in index.css (keyed on data-printable).
 *
 * Notes print only when the admin marked them printable, and even then
 * secret field values are left off: the report says where to find them.
 */
export interface ReportSettings {
  companyName?: string | null;
  logoPath?: string | null;
  contactPhone?: string | null;
  contactEmail?: string | null;
}

export default function ClientReportPage() {
  const { data } = useQuery<ClientDashboardData>({ queryKey: ["/api/dashboard/client"] });
  const { data: timeline = [] } = useQuery<TimelinePost[]>({ queryKey: ["/api/timeline/client"], enabled: !!data });
  const { data: tasks = [] } = useQuery<TaskRow[]>({ queryKey: ["/api/tasks/client"], enabled: !!data });
  const { data: settings } = useQuery<ReportSettings>({ queryKey: ["/api/settings/public"] });
  const { data: assets = [] } = useQuery<Asset[]>({ queryKey: ["/api/assets"], enabled: !!data });
  const { data: notes = [] } = useQuery<NoteData[]>({ queryKey: ["/api/client-notes"], enabled: !!data });

  if (!data) {
    return (
      <AppLayout>
        <div className="mx-auto max-w-md py-20 text-center text-muted-foreground">Loading report…</div>
      </AppLayout>
    );
  }
  return (
    <AppLayout>
      <ClientReportView data={data} timeline={timeline} tasks={tasks} assets={assets} notes={notes} settings={settings ?? {}} />
    </AppLayout>
  );
}

export function ClientReportView({ data, timeline, tasks, assets = [], notes = [], settings }: { data: ClientDashboardData; timeline: TimelinePost[]; tasks: TaskRow[]; assets?: Asset[]; notes?: NoteData[]; settings: ReportSettings }) {
  const [, navigate] = useLocation();
  const companyName = settings.companyName || "SD Tech Pros";
  const today = format(new Date(), "MMMM d, yyyy");
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const portalUrl = origin ? `${origin.replace(/^https?:\/\//, "")}/client` : "";
  const printableNotes = notes.filter(n => n.isPrintable);

  const byProject = <T extends { projectId: number }>(rows: T[]) => {
    const m = new Map<number, T[]>();
    for (const r of rows) { if (!m.has(r.projectId)) m.set(r.projectId, []); m.get(r.projectId)!.push(r); }
    return m;
  };
  const timelineByProject = byProject(timeline);
  const tasksByProject = byProject(tasks);

  const order = ["in_progress", "planning", "on_hold", "completed"];
  const rank = (s: string) => { const i = order.indexOf(s.toLowerCase().replace(/\s+/g, "_")); return i === -1 ? 99 : i; };
  const projects = [...data.projects].sort((a, b) => rank(a.status) - rank(b.status));
  const totalPosts = timeline.length;

  const assetsByCategory = new Map<string, Asset[]>();
  for (const a of assets) {
    const k = a.category || "other";
    if (!assetsByCategory.has(k)) assetsByCategory.set(k, []);
    assetsByCategory.get(k)!.push(a);
  }
  const CATEGORY_ORDER = ["router", "firewall", "switch", "ap", "camera", "nvr", "server", "ups", "other"];
  const assetCategories = Array.from(assetsByCategory.keys()).sort((a, b) => {
    const ia = CATEGORY_ORDER.indexOf(a), ib = CATEGORY_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  // Only show columns that at least one device fills in, so sparse
  // inventories don't print as a grid of dashes.
  const invCols = {
    serial: assets.some(a => a.serialNumber),
    location: assets.some(a => a.location),
    installed: assets.some(a => a.installedAt),
    warranty: assets.some(a => a.warrantyExpiresAt),
  };
  const invColCount = 2 + Number(invCols.serial) + Number(invCols.location) + Number(invCols.installed) + Number(invCols.warranty);

  return (
    <div data-printable className="report">
      {/* Screen-only toolbar */}
      <div className="no-print sticky top-0 z-20 border-b border-border bg-background">
        <div className="mx-auto flex max-w-[860px] items-center justify-between px-4 py-3">
          <Button variant="ghost" size="sm" onClick={() => navigate("/client")}>
            <ArrowLeft className="h-4 w-4" /> Back to dashboard
          </Button>
          <Button onClick={() => window.print()}>
            <Printer className="h-4 w-4" /> Print / Save as PDF
          </Button>
        </div>
      </div>

      <div className="mx-auto max-w-[860px] px-4 py-8 print:max-w-none print:px-0 print:py-0">
        {/* Report header */}
        <header className="avoid-break flex flex-wrap items-start justify-between gap-6 border-b-2 border-foreground pb-5">
          <div className="flex min-w-0 flex-col gap-1">
            <p className="font-display text-[12px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Project report</p>
            <h1 className="text-3xl leading-none sm:text-4xl">{data.client.name}</h1>
            <p className="mt-1 text-[13.5px] text-muted-foreground">
              Prepared {today}
              {data.client.contactPerson ? ` for ${data.client.contactPerson}` : ""}
              {" · "}{projects.length} project{projects.length === 1 ? "" : "s"} · {totalPosts} update{totalPosts === 1 ? "" : "s"}
              {assets.length > 0 && <> · {assets.length} device{assets.length === 1 ? "" : "s"}</>}
            </p>
          </div>
          <div className="flex flex-col items-end gap-1 text-right">
            {settings.logoPath ? (
              <img src={settings.logoPath} alt={companyName} className="h-10 object-contain" />
            ) : (
              <span className="flex items-center gap-2">
                <span className="flex h-8 w-8 items-center justify-center rounded-md bg-foreground font-display text-sm font-bold text-background">SD</span>
                <span className="font-display text-xl font-bold">{companyName}</span>
              </span>
            )}
            <p className="text-[12.5px] text-muted-foreground">
              {[settings.contactPhone, settings.contactEmail].filter(Boolean).join(" · ")}
            </p>
            {portalUrl && (
              <p className="text-[12.5px] text-muted-foreground">Updates and photos: <span className="font-semibold text-foreground">{portalUrl}</span></p>
            )}
          </div>
        </header>

        {projects.length === 0 ? (
          <p className="py-10 text-center text-muted-foreground">No projects to report on yet.</p>
        ) : (
          <div className="flex flex-col gap-10 pt-8 print:gap-8 print:pt-6">
            {projects.map((project, idx) => {
              const meta = projectStatusMeta(project.status);
              const posts = [...(timelineByProject.get(project.id) ?? [])].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
              const projectTasks = tasksByProject.get(project.id) ?? [];
              const done = projectTasks.filter(t => t.completedAt);
              const open = projectTasks.filter(t => !t.completedAt);
              const progress = Math.max(0, Math.min(100, project.progress ?? 0));

              return (
                <section key={project.id} className={idx > 0 ? "print:page-break-before" : ""}>
                  {/* Project summary */}
                  <div className="avoid-break flex flex-col gap-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <h2 className="text-2xl leading-tight">{project.name}</h2>
                        {project.description && <p className="mt-1 text-[14px] text-muted-foreground">{project.description}</p>}
                      </div>
                      <Badge variant={meta.variant}>{meta.label}</Badge>
                    </div>
                    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 border-y border-border py-3 text-[13px] sm:grid-cols-4">
                      <Stat label="Start" value={project.startDate ? format(new Date(project.startDate), "MMM d, yyyy") : "—"} />
                      <Stat label="Due" value={project.dueDate ? format(new Date(project.dueDate), "MMM d, yyyy") : "—"} />
                      <Stat label="Progress" value={`${progress}%`} />
                      <Stat label="Budget" value={project.budget != null ? formatCurrency(project.budget) : "—"} />
                    </dl>
                  </div>

                  {/* Checklist */}
                  {projectTasks.length > 0 && (
                    <div className="mt-6 print:mt-5">
                      <SectionTitle>Checklist · {done.length} of {projectTasks.length} complete</SectionTitle>
                      <ul className="mt-2 flex flex-col">
                        {[...done, ...open].map(task => (
                          <li key={task.id} className="flex items-start gap-3 border-b border-border py-2 last:border-b-0">
                            <span className={`mt-[3px] flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${task.completedAt ? "border-foreground bg-foreground text-background" : "border-input"}`}>
                              {task.completedAt && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className={`text-[14px] ${task.completedAt ? "text-muted-foreground line-through" : ""}`}>{task.title}</p>
                              {task.description && <p className="mt-0.5 whitespace-pre-wrap text-[12.5px] text-muted-foreground">{task.description}</p>}
                              {task.completedAt && <p className="mt-0.5 text-[11.5px] text-muted-foreground">Completed {format(new Date(task.completedAt), "MMM d, yyyy")}</p>}
                            </div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Work log */}
                  {posts.length > 0 && (
                    <div className="mt-6 print:mt-5">
                      <SectionTitle>Work log · {posts.length} update{posts.length === 1 ? "" : "s"}</SectionTitle>
                      <div className="mt-2 flex flex-col">
                        {posts.map(post => {
                          let images: string[] = [];
                          if (post.imagePaths) { try { images = JSON.parse(post.imagePaths); } catch { images = []; } }
                          return (
                            <article key={post.id} className="grid gap-x-6 gap-y-2 border-b border-border py-5 last:border-b-0 sm:grid-cols-[120px_1fr]">
                              <div className="avoid-break text-[12.5px] leading-snug text-muted-foreground sm:pt-1">
                                <p className="font-semibold text-foreground">{format(new Date(post.createdAt), "MMM d, yyyy")}</p>
                                <p>{format(new Date(post.createdAt), "h:mm a")}</p>
                                {post.authorName && <p className="mt-0.5">{post.authorName}</p>}
                              </div>
                              <div className="min-w-0">
                                <h4 className="text-[17px] font-semibold leading-snug">{post.title}</h4>
                                {post.notes && <PostBody text={post.notes} className="mt-1.5 text-[14px] leading-relaxed text-foreground/85" />}
                                {images.length > 0 && (
                                  <div className="mt-3 grid grid-cols-3 gap-2 print:gap-1.5">
                                    {images.map((src, i) => (
                                      <img key={i} src={src} alt="" className="aspect-[4/3] w-full rounded-md border border-border object-cover" />
                                    ))}
                                  </div>
                                )}
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}

        {/* Notes the admin marked printable. Secret values are never printed. */}
        {printableNotes.length > 0 && (
          <section className={`mt-10 print:mt-0 ${projects.length > 0 ? "print:page-break-before" : ""}`}>
            <div className="avoid-break flex flex-wrap items-end justify-between gap-3 border-b border-border pb-3">
              <div>
                <p className="font-display text-[12px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Reference</p>
                <h2 className="text-2xl leading-tight">Notes</h2>
              </div>
              {portalUrl && <p className="text-[12.5px] text-muted-foreground">Passwords and codes are kept in the portal: {portalUrl}/notes</p>}
            </div>
            <div className="mt-4 grid gap-4 sm:grid-cols-2 print:grid-cols-2">
              {printableNotes.map(n => {
                const fields = parseNoteFields(n.fields);
                const shown = fields.filter(f => !f.isSecret);
                const hidden = fields.length - shown.length;
                return (
                  <article key={n.id} className="avoid-break flex flex-col gap-2 rounded-md border border-border p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <h4 className="text-[15px] font-semibold leading-snug">{n.title}</h4>
                      <span className="shrink-0 rounded border border-input px-1.5 py-0.5 font-display text-[10.5px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">{noteCategoryLabel(n.category)}</span>
                    </div>
                    {shown.length > 0 && (
                      <dl className="flex flex-col gap-1 text-[13px]">
                        {shown.map((f, i) => (
                          <div key={i} className="flex items-baseline justify-between gap-3 border-b border-border/60 pb-1 last:border-b-0">
                            <dt className="text-muted-foreground">{f.label}</dt>
                            <dd className="font-mono text-right">{f.value}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                    {hidden > 0 && (
                      <p className="text-[12px] italic text-muted-foreground">{hidden} secure value{hidden === 1 ? "" : "s"} not printed. View in the portal.</p>
                    )}
                    {n.content && <PostBody text={n.content} className="text-[13px] leading-relaxed text-foreground/85" />}
                  </article>
                );
              })}
            </div>
          </section>
        )}

        {/* Equipment inventory: everything logged for this client, with the notes left on each device. */}
        {assets.length > 0 && (
          <section className={`mt-10 print:mt-0 ${projects.length > 0 || printableNotes.length > 0 ? "print:page-break-before" : ""}`}>
            <div className="avoid-break flex flex-wrap items-end justify-between gap-3 border-b border-border pb-3">
              <div>
                <p className="font-display text-[12px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Equipment</p>
                <h2 className="text-2xl leading-tight">Installed inventory</h2>
              </div>
              <p className="text-[13px] text-muted-foreground">{assets.length} device{assets.length === 1 ? "" : "s"}</p>
            </div>
            <table className="mt-3 w-full table-fixed border-collapse text-[13px]">
              <colgroup>
                <col style={{ width: "22%" }} />
                <col />
                {invCols.serial && <col style={{ width: "17%" }} />}
                {invCols.location && <col style={{ width: "18%" }} />}
                {invCols.installed && <col style={{ width: "12%" }} />}
                {invCols.warranty && <col style={{ width: "13%" }} />}
              </colgroup>
              <thead>
                <tr className="border-b-2 border-foreground text-left font-display text-[11px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
                  <th className="py-2 pr-3 font-semibold">Device</th>
                  <th className="py-2 pr-3 font-semibold">Make / model</th>
                  {invCols.serial && <th className="py-2 pr-3 font-semibold">Serial</th>}
                  {invCols.location && <th className="py-2 pr-3 font-semibold">Location</th>}
                  {invCols.installed && <th className="py-2 pr-3 font-semibold">Installed</th>}
                  {invCols.warranty && <th className="py-2 font-semibold">Warranty</th>}
                </tr>
              </thead>
              <tbody>
                {assetCategories.map(cat => (
                  <Fragment key={cat}>
                    <tr className="avoid-break">
                      <td colSpan={invColCount} className="pb-1 pt-4 font-display text-[11.5px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                        {CATEGORY_LABELS[cat] || cat} <span className="text-foreground/40">· {assetsByCategory.get(cat)!.length}</span>
                      </td>
                    </tr>
                    {assetsByCategory.get(cat)!.map(a => {
                      const w = warrantyStatus(a.warrantyExpiresAt);
                      return (
                        <Fragment key={a.id}>
                          <tr className={`avoid-break align-top ${a.notes ? "" : "border-b border-border"}`}>
                            <td className="py-2 pr-3 font-semibold">{a.name}</td>
                            <td className="py-2 pr-3 text-foreground/85">
                              {[a.manufacturer, a.model].filter(Boolean).join(" ")}
                              {a.firmware && <span className="block font-mono text-[11.5px] text-muted-foreground">fw {a.firmware}</span>}
                            </td>
                            {invCols.serial && <td className="py-2 pr-3 font-mono text-[12.5px]">{a.serialNumber}</td>}
                            {invCols.location && <td className="py-2 pr-3 text-foreground/85">{a.location}</td>}
                            {invCols.installed && <td className="py-2 pr-3 whitespace-nowrap text-foreground/85">{a.installedAt ? format(new Date(a.installedAt), "MMM d, yyyy") : ""}</td>}
                            {invCols.warranty && (
                              <td className="py-2 whitespace-nowrap">
                                {a.warrantyExpiresAt && (
                                  <span className={w?.variant === "danger" ? "font-semibold text-destructive" : w?.variant === "warning" ? "font-semibold text-warning" : ""}>
                                    {w?.variant === "danger" ? "Expired " : "To "}{format(new Date(a.warrantyExpiresAt), "MMM yyyy")}
                                  </span>
                                )}
                              </td>
                            )}
                          </tr>
                          {a.notes && (
                            <tr className="avoid-break border-b border-border">
                              <td colSpan={invColCount} className="pb-2.5 pl-4 pr-3 text-[12.5px] leading-relaxed text-foreground/80">
                                <PostBody text={a.notes} />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </section>
        )}

        <footer className="mt-10 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4 text-[12px] text-muted-foreground print:mt-8">
          <span>{companyName}{portalUrl ? ` · Updates, photos and invoices at ${portalUrl}` : ""}</span>
          <span>Generated {today}</span>
        </footer>
      </div>
    </div>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h3 className="font-display text-[12.5px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">{children}</h3>;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="font-display text-[11px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">{label}</dt>
      <dd className="font-medium">{value}</dd>
    </div>
  );
}
