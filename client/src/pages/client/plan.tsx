import { useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import AppLayout from "@/components/layout/AppLayout";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Check, CreditCard, Download, Package, Plus, AlertCircle } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { getStripe } from "@/lib/stripe";
import PaymentMethodForm from "@/components/billing/PaymentMethodForm";
import { useMinimumLoading } from "@/hooks/use-delayed-loading";
import { Reveal } from "@/components/layout/Reveal";

interface AvailablePlan {
  id: number;
  name: string;
  description: string | null;
  monthlyPrice: number;
  includedHours: number | null;
  features: string | null;
  isActive: boolean;
}

interface PlanRow {
  id: number;
  clientId: number;
  planId: number;
  status: string;
  startedAt: string;
  plan: AvailablePlan;
}

interface StripeConfig { enabled: boolean; publishableKey: string | null }

interface Billing {
  hasCustomer: boolean;
  paymentMethod: { last4: string; brand: string; expMonth: number; expYear: number } | null;
  invoices: Array<{
    id: string; number: string | null; amountDue: number; amountPaid: number; status: string | null;
    created: number; periodStart: number | null; periodEnd: number | null;
    hostedInvoiceUrl: string | null; invoicePdf: string | null;
  }>;
  subscription: {
    clientPlanId: number;
    stripeSubscriptionId: string | null;
    stripeStatus: string | null;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
    plan: AvailablePlan;
  } | null;
}

export default function ClientPlanPage() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const { data: plan, isLoading: isLoadingRaw } = useQuery<PlanRow | null>({ queryKey: ["/api/my/plan"] });
  const { data: available = [] } = useQuery<AvailablePlan[]>({ queryKey: ["/api/service-plans"] });
  const { data: config } = useQuery<StripeConfig>({ queryKey: ["/api/stripe/config"] });
  const { data: billing, isLoading: billingLoadingRaw } = useQuery<Billing>({
    queryKey: ["/api/stripe/billing"],
    enabled: config?.enabled === true && !!plan,
  });
  // Ensure the skeleton shows for at least ~500ms so the page feels like
  // it's loading rather than snapping instantly from cache.
  const isLoading = useMinimumLoading(isLoadingRaw);
  const billingLoading = useMinimumLoading(billingLoadingRaw);

  const [cardOpen, setCardOpen] = useState(false);
  const [switchOpen, setSwitchOpen] = useState(false);
  const stripePromise = useMemo(() => (config?.enabled ? getStripe() : null), [config?.enabled]);

  const features: string[] = (() => {
    if (!plan?.plan.features) return [];
    try {
      const parsed = JSON.parse(plan.plan.features);
      return Array.isArray(parsed) ? parsed.filter(s => typeof s === "string") : [];
    } catch { return []; }
  })();

  const choosePlan = useMutation({
    mutationFn: async (planId: number) => {
      const res = await apiRequest("POST", "/api/my/plan", { planId });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/my/plan"] });
      queryClient.invalidateQueries({ queryKey: ["/api/stripe/billing"] });
      setSwitchOpen(false);
      toast({ title: "Plan selected", description: "Add a card to turn on autopay." });
    },
    onError: (err: Error) => toast({ title: "Couldn't select plan", description: err.message, variant: "destructive" }),
  });

  const subscribe = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/stripe/subscribe", {});
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/stripe/billing"] });
      toast({ title: "Autopay enabled", description: "Your subscription is active." });
    },
    onError: (err: Error) => toast({ title: "Couldn't start autopay", description: err.message, variant: "destructive" }),
  });

  const cancelSub = useMutation({
    mutationFn: async () => { await apiRequest("POST", "/api/stripe/cancel", {}); },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/stripe/billing"] });
      toast({ title: "Autopay will end", description: "You'll have access through the current period." });
    },
    onError: (err: Error) => toast({ title: "Couldn't cancel", description: err.message, variant: "destructive" }),
  });

  const resumeSub = useMutation({
    mutationFn: async () => { await apiRequest("POST", "/api/stripe/resume", {}); },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/stripe/billing"] });
      toast({ title: "Autopay resumed" });
    },
    onError: (err: Error) => toast({ title: "Couldn't resume", description: err.message, variant: "destructive" }),
  });

  const removeCard = useMutation({
    mutationFn: async () => { await apiRequest("POST", "/api/stripe/remove-payment-method", {}); },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/stripe/billing"] });
      toast({ title: "Card removed" });
    },
    onError: (err: Error) => toast({ title: "Couldn't remove card", description: err.message, variant: "destructive" }),
  });

  const activePlans = available.filter(p => p.isActive);

  return (
    <AppLayout>
      <div className="mx-auto max-w-[900px] px-4 py-7 sm:px-6 lg:px-8 space-y-6">
        <div>
          <p className="font-display text-[13px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">Account</p>
          <h1 className="text-3xl sm:text-4xl">Your service plan</h1>
        </div>

        {isLoading ? (
          <Skeleton className="h-64 w-full" />
        ) : !plan ? (
          <Reveal>
            <PlanCatalog
              plans={activePlans}
              currentPlanId={null}
              onChoose={(id) => choosePlan.mutate(id)}
              submitting={choosePlan.isPending}
              emptyMessage="No plans are available right now. Reach out and we'll set something up."
            />
          </Reveal>
        ) : (
          <Reveal>
            <div className="rounded-lg border bg-card overflow-hidden">
              <div className="px-6 py-5 border-b">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div>
                    <h2 className="text-2xl font-semibold">{plan.plan.name}</h2>
                    {plan.plan.description && (
                      <p className="text-sm text-muted-foreground mt-1">{plan.plan.description}</p>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <SubscriptionBadge billing={billing} />
                    {activePlans.length > 1 && (
                      <Button variant="outline" size="sm" onClick={() => setSwitchOpen(true)}>Change plan</Button>
                    )}
                  </div>
                </div>
              </div>
              <div className="px-6 py-5 grid sm:grid-cols-3 gap-5">
                <Stat label="Monthly" value={formatCurrency(plan.plan.monthlyPrice)} />
                {plan.plan.includedHours != null && (
                  <Stat label="Included hours" value={`${plan.plan.includedHours}/mo`} />
                )}
                <Stat label="Active since" value={format(new Date(plan.startedAt), "MMM yyyy")} />
              </div>
              {features.length > 0 && (
                <div className="px-6 py-5 border-t">
                  <p className="font-display text-sm font-semibold uppercase tracking-[0.1em] text-muted-foreground mb-3">What's included</p>
                  <ul className="grid sm:grid-cols-2 gap-x-6 gap-y-2">
                    {features.map((f, i) => (
                      <li key={i} className="flex items-start gap-2 text-sm">
                        <Check className="h-4 w-4 text-primary mt-0.5 flex-shrink-0" />
                        <span>{f}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {!config?.enabled ? (
              <div className="rounded-lg border bg-muted/30 p-5 text-sm text-muted-foreground">
                Online payments aren't set up yet. We'll invoice you through our usual billing process.
              </div>
            ) : billingLoading ? (
              <Skeleton className="h-40 w-full" />
            ) : (
              <>
                <PaymentSection
                  billing={billing}
                  onAddCard={() => setCardOpen(true)}
                  onRemoveCard={() => { if (confirm("Remove this card? Autopay will stop.")) removeCard.mutate(); }}
                  onSubscribe={() => subscribe.mutate()}
                  subscribing={subscribe.isPending}
                  onCancelSub={() => { if (confirm("Turn off autopay at the end of this billing period?")) cancelSub.mutate(); }}
                  onResumeSub={() => resumeSub.mutate()}
                />
                <InvoicesSection invoices={billing?.invoices || []} />
              </>
            )}
          </Reveal>
        )}
      </div>

      <Dialog open={cardOpen} onOpenChange={setCardOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Add a payment method</DialogTitle></DialogHeader>
          {stripePromise && (
            <PaymentMethodForm
              stripePromise={stripePromise}
              onCancel={() => setCardOpen(false)}
              onSaved={() => {
                setCardOpen(false);
                queryClient.invalidateQueries({ queryKey: ["/api/stripe/billing"] });
              }}
            />
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={switchOpen} onOpenChange={setSwitchOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader><DialogTitle>Choose a different plan</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground -mt-2">
            Your current plan will end and the new one takes effect right away. Any existing autopay will be cancelled — you'll re-enable it on the new plan.
          </p>
          <PlanCatalog
            plans={activePlans}
            currentPlanId={plan?.planId ?? null}
            onChoose={(id) => choosePlan.mutate(id)}
            submitting={choosePlan.isPending}
            compact
          />
        </DialogContent>
      </Dialog>
    </AppLayout>
  );
}

function PlanCatalog({
  plans,
  currentPlanId,
  onChoose,
  submitting,
  emptyMessage,
  compact,
}: {
  plans: AvailablePlan[];
  currentPlanId: number | null;
  onChoose: (id: number) => void;
  submitting: boolean;
  emptyMessage?: string;
  compact?: boolean;
}) {
  if (plans.length === 0) {
    return (
      <div className="rounded-lg border border-dashed p-10 text-center">
        <Package className="h-10 w-10 mx-auto text-muted-foreground mb-3" />
        <p className="font-display text-xl font-semibold">Nothing to choose yet</p>
        <p className="text-sm text-muted-foreground mt-1">{emptyMessage || "No plans are available right now."}</p>
      </div>
    );
  }

  return (
    <div className={compact ? "space-y-3" : "space-y-4"}>
      {!compact && (
        <p className="text-sm text-muted-foreground">
          Pick the plan that fits how much support you expect each month. You can switch any time.
        </p>
      )}
      <div className={`grid gap-4 ${plans.length >= 3 ? "lg:grid-cols-3" : "sm:grid-cols-2"}`}>
        {plans.map(p => {
          const features = parseFeatures(p.features);
          const isCurrent = currentPlanId === p.id;
          return (
            <div key={p.id} className={`rounded-lg border bg-card p-5 flex flex-col ${isCurrent ? "border-primary" : ""}`}>
              <div className="flex items-start justify-between gap-2">
                <h3 className="text-lg font-semibold">{p.name}</h3>
                {isCurrent && <Badge variant="success">Current</Badge>}
              </div>
              <div className="mt-3">
                <span className="text-3xl font-semibold">{formatCurrency(p.monthlyPrice)}</span>
                <span className="text-sm text-muted-foreground ml-1">/mo</span>
              </div>
              {p.includedHours != null && (
                <p className="text-xs text-muted-foreground mt-1">{p.includedHours} hours of support included</p>
              )}
              {p.description && (
                <p className="text-sm text-muted-foreground mt-3">{p.description}</p>
              )}
              {features.length > 0 && (
                <ul className="mt-4 space-y-1.5 flex-1">
                  {features.map((f, i) => (
                    <li key={i} className="flex items-start gap-2 text-sm">
                      <Check className="h-4 w-4 text-primary mt-0.5 flex-shrink-0" />
                      <span>{f}</span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-5">
                <Button
                  className="w-full"
                  variant={isCurrent ? "outline" : "default"}
                  disabled={isCurrent || submitting}
                  onClick={() => onChoose(p.id)}
                >
                  {isCurrent ? "Your current plan" : submitting ? "Selecting…" : "Choose this plan"}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function parseFeatures(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(s => typeof s === "string") : [];
  } catch { return []; }
}

function SubscriptionBadge({ billing }: { billing: Billing | undefined }) {
  const status = billing?.subscription?.stripeStatus;
  const willCancel = billing?.subscription?.cancelAtPeriodEnd;
  if (!billing?.subscription?.stripeSubscriptionId) return <Badge variant="secondary">Not billing</Badge>;
  if (willCancel) return <Badge variant="outline">Ending soon</Badge>;
  if (status === "active" || status === "trialing") return <Badge variant="success">Autopay on</Badge>;
  if (status === "past_due" || status === "unpaid") return <Badge variant="destructive">Payment failed</Badge>;
  if (status === "incomplete") return <Badge variant="secondary">Add a card</Badge>;
  if (status === "canceled") return <Badge variant="outline">Canceled</Badge>;
  return <Badge variant="secondary">{status || "Unknown"}</Badge>;
}

function PaymentSection({ billing, onAddCard, onRemoveCard, onSubscribe, subscribing, onCancelSub, onResumeSub }: {
  billing: Billing | undefined;
  onAddCard: () => void;
  onRemoveCard: () => void;
  onSubscribe: () => void;
  subscribing: boolean;
  onCancelSub: () => void;
  onResumeSub: () => void;
}) {
  const pm = billing?.paymentMethod;
  const sub = billing?.subscription;
  const nextCharge = sub?.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null;

  return (
    <div className="rounded-lg border bg-card">
      <div className="px-6 py-4 border-b">
        <h3 className="font-semibold">Payment & autopay</h3>
      </div>
      <div className="px-6 py-5 space-y-4">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-md bg-muted flex items-center justify-center">
              <CreditCard className="h-5 w-5 text-muted-foreground" />
            </div>
            <div>
              {pm ? (
                <>
                  <p className="font-medium capitalize">{pm.brand} ending in {pm.last4}</p>
                  <p className="text-xs text-muted-foreground">Expires {String(pm.expMonth).padStart(2, "0")}/{String(pm.expYear).slice(-2)}</p>
                </>
              ) : (
                <>
                  <p className="font-medium">No card on file</p>
                  <p className="text-xs text-muted-foreground">Add a card to turn on autopay.</p>
                </>
              )}
            </div>
          </div>
          <div className="flex gap-2">
            {pm && <Button variant="outline" size="sm" onClick={onRemoveCard}>Remove</Button>}
            <Button size="sm" onClick={onAddCard}>
              <Plus className="h-4 w-4 mr-1" /> {pm ? "Replace card" : "Add card"}
            </Button>
          </div>
        </div>

        {sub?.stripeStatus === "past_due" && (
          <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
            <AlertCircle className="h-4 w-4 text-destructive mt-0.5 flex-shrink-0" />
            <p>Your last payment failed. Update your card above and the next retry should go through.</p>
          </div>
        )}

        {!sub?.stripeSubscriptionId ? (
          <div className="flex items-center justify-between gap-4 pt-2 border-t">
            <div>
              <p className="font-medium">Autopay is off</p>
              <p className="text-xs text-muted-foreground">
                {pm ? "Turn on autopay to be billed monthly automatically." : "Add a card first, then turn on autopay."}
              </p>
            </div>
            <Button onClick={onSubscribe} disabled={subscribing || !pm}>
              {subscribing ? "Starting…" : "Turn on autopay"}
            </Button>
          </div>
        ) : sub.cancelAtPeriodEnd ? (
          <div className="flex items-center justify-between gap-4 pt-2 border-t">
            <div>
              <p className="font-medium">Autopay ending {nextCharge && format(nextCharge, "MMM d, yyyy")}</p>
              <p className="text-xs text-muted-foreground">Your plan stays active until then.</p>
            </div>
            <Button variant="outline" onClick={onResumeSub}>Keep autopay on</Button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-4 pt-2 border-t">
            <div>
              <p className="font-medium">Autopay is on</p>
              <p className="text-xs text-muted-foreground">
                {nextCharge ? `Next charge on ${format(nextCharge, "MMM d, yyyy")}.` : "Your card will be billed monthly."}
              </p>
            </div>
            <Button variant="outline" onClick={onCancelSub}>Turn off autopay</Button>
          </div>
        )}
      </div>
    </div>
  );
}

function InvoicesSection({ invoices }: { invoices: Billing["invoices"] }) {
  if (!invoices.length) {
    return (
      <div className="rounded-lg border bg-card">
        <div className="px-6 py-4 border-b"><h3 className="font-semibold">Invoices</h3></div>
        <div className="px-6 py-6 text-sm text-muted-foreground">No invoices yet. You'll see them here once billing starts.</div>
      </div>
    );
  }
  return (
    <div className="rounded-lg border bg-card">
      <div className="px-6 py-4 border-b"><h3 className="font-semibold">Invoices</h3></div>
      <div className="divide-y">
        {invoices.map(inv => {
          const amount = formatCurrencyCents(inv.amountDue);
          const dateLabel = inv.created ? format(new Date(inv.created * 1000), "MMM d, yyyy") : "";
          return (
            <div key={inv.id} className="px-6 py-3 flex items-center gap-4 flex-wrap">
              <div className="flex-1 min-w-0">
                <p className="font-medium">{inv.number || "Invoice"}</p>
                <p className="text-xs text-muted-foreground">{dateLabel}</p>
              </div>
              <div className="text-sm text-right">
                <p>{amount}</p>
                <StatusLabel status={inv.status} />
              </div>
              <div className="flex gap-1">
                {inv.hostedInvoiceUrl && (
                  <a href={inv.hostedInvoiceUrl} target="_blank" rel="noopener noreferrer">
                    <Button variant="ghost" size="sm">View</Button>
                  </a>
                )}
                {inv.invoicePdf && (
                  <a href={inv.invoicePdf} target="_blank" rel="noopener noreferrer">
                    <Button variant="ghost" size="icon" aria-label="Download PDF">
                      <Download className="h-4 w-4" />
                    </Button>
                  </a>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function StatusLabel({ status }: { status: string | null }) {
  if (!status) return null;
  const tone = status === "paid" ? "text-emerald-600" : status === "open" ? "text-amber-600" : status === "uncollectible" || status === "void" ? "text-destructive" : "text-muted-foreground";
  return <p className={`text-[11px] uppercase tracking-wide ${tone}`}>{status}</p>;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-[11px] uppercase tracking-wide text-muted-foreground font-medium">{label}</p>
      <p className="font-semibold text-xl mt-0.5">{value}</p>
    </div>
  );
}

function formatCurrency(n: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);
}
function formatCurrencyCents(cents: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}
