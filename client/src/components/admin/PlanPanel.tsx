import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { format } from "date-fns";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CreditCard } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

interface Plan {
  id: number;
  name: string;
  description: string | null;
  monthlyPrice: number;
  includedHours: number | null;
  features: string | null;
  isActive: boolean;
}

interface ClientPlan {
  id: number;
  status: string;
  startedAt: string;
  plan: Plan;
}

interface Billing {
  hasCustomer: boolean;
  paymentMethod: { last4: string; brand: string; expMonth: number; expYear: number } | null;
  subscription: {
    stripeSubscriptionId: string | null;
    stripeStatus: string | null;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
  } | null;
}
interface StripeConfig { enabled: boolean }

export default function PlanPanel({ clientId }: { clientId: number }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: plan, isLoading } = useQuery<ClientPlan | null>({ queryKey: [`/api/clients/${clientId}/plan`] });
  const { data: available = [] } = useQuery<Plan[]>({ queryKey: ["/api/service-plans"] });
  const { data: config } = useQuery<StripeConfig>({ queryKey: ["/api/stripe/config"] });
  const { data: billing } = useQuery<Billing>({
    queryKey: [`/api/stripe/billing?clientId=${clientId}`],
    enabled: config?.enabled === true && !!plan,
  });

  const assign = useMutation({
    mutationFn: async (planId: number) => {
      const res = await apiRequest("POST", `/api/clients/${clientId}/plan`, { planId });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/clients/${clientId}/plan`] });
      queryClient.invalidateQueries({ queryKey: [`/api/stripe/billing?clientId=${clientId}`] });
      toast({ title: "Plan assigned" });
    },
    onError: (err: Error) => toast({ title: "Couldn't assign", description: err.message, variant: "destructive" }),
  });

  const cancel = useMutation({
    mutationFn: async () => { await apiRequest("DELETE", `/api/clients/${clientId}/plan`); },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/clients/${clientId}/plan`] });
      queryClient.invalidateQueries({ queryKey: [`/api/stripe/billing?clientId=${clientId}`] });
      toast({ title: "Plan cancelled" });
    },
    onError: (err: Error) => toast({ title: "Cancel failed", description: err.message, variant: "destructive" }),
  });

  if (isLoading) return <p className="text-sm text-muted-foreground text-center py-6">Loading…</p>;

  return (
    <div className="space-y-4">
      {plan ? (
        <div className="rounded-lg border bg-card p-5">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <p className="font-semibold text-lg">{plan.plan.name}</p>
                <SubBadge billing={billing} enabled={!!config?.enabled} />
              </div>
              <p className="text-sm text-muted-foreground mt-1">
                ${plan.plan.monthlyPrice}/mo
                {plan.plan.includedHours != null && ` · ${plan.plan.includedHours}h included`}
                {plan.startedAt && ` · Since ${format(new Date(plan.startedAt), "MMM yyyy")}`}
              </p>
              {config?.enabled && (
                <div className="mt-3 space-y-1 text-xs text-muted-foreground">
                  {billing?.paymentMethod ? (
                    <p className="flex items-center gap-1.5">
                      <CreditCard className="h-3.5 w-3.5" />
                      <span className="capitalize">{billing.paymentMethod.brand}</span> ending in {billing.paymentMethod.last4}
                    </p>
                  ) : (
                    <p>No card on file</p>
                  )}
                  {billing?.subscription?.currentPeriodEnd && (
                    <p>
                      {billing.subscription.cancelAtPeriodEnd ? "Ends" : "Next charge"}{" "}
                      {format(new Date(billing.subscription.currentPeriodEnd), "MMM d, yyyy")}
                    </p>
                  )}
                </div>
              )}
            </div>
            <Button variant="outline" size="sm" onClick={() => { if (confirm("Cancel this plan? The Stripe subscription will be cancelled too.")) cancel.mutate(); }}>Cancel plan</Button>
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-dashed p-5 text-sm text-muted-foreground">
          No active plan on this client. Assign one below if they're on a managed-services agreement.
        </div>
      )}

      {available.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No plans defined yet. <Link href="/admin/service-plans"><a className="underline">Create one</a></Link>.
        </p>
      ) : (
        <div className="flex gap-2 items-end">
          <div className="flex-1">
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground font-medium mb-1">Assign {plan ? "new" : "a"} plan</p>
            <Select onValueChange={v => assign.mutate(parseInt(v))}>
              <SelectTrigger><SelectValue placeholder="Pick a plan…" /></SelectTrigger>
              <SelectContent>
                {available.filter(p => p.isActive).map(p => (
                  <SelectItem key={p.id} value={String(p.id)}>{p.name} · ${p.monthlyPrice}/mo</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      )}

      {config?.enabled && plan && !billing?.subscription?.stripeSubscriptionId && (
        <p className="text-xs text-muted-foreground">
          Billing hasn't started yet. The client can turn on autopay from their account page after adding a card.
        </p>
      )}
    </div>
  );
}

function SubBadge({ billing, enabled }: { billing: Billing | undefined; enabled: boolean }) {
  if (!enabled) return <Badge variant="success">Active</Badge>;
  const sub = billing?.subscription;
  if (!sub?.stripeSubscriptionId) return <Badge variant="secondary">No billing</Badge>;
  if (sub.cancelAtPeriodEnd) return <Badge variant="outline">Ending soon</Badge>;
  if (sub.stripeStatus === "active" || sub.stripeStatus === "trialing") return <Badge variant="success">Autopay on</Badge>;
  if (sub.stripeStatus === "past_due" || sub.stripeStatus === "unpaid") return <Badge variant="destructive">Past due</Badge>;
  if (sub.stripeStatus === "incomplete") return <Badge variant="secondary">Awaiting card</Badge>;
  return <Badge variant="secondary">{sub.stripeStatus || "Unknown"}</Badge>;
}
