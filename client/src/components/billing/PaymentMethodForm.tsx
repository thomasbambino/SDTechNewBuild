// Embedded Stripe Elements card form. Wraps PaymentElement in Elements
// provider using a SetupIntent client_secret fetched from our server. On
// success it calls /api/stripe/set-default-payment-method so the card
// becomes the customer's default (and autopay engages).

import { useEffect, useState } from "react";
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import type { Stripe, StripeElementsOptions } from "@stripe/stripe-js";
import { Button } from "@/components/ui/button";
import { Loader2 } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

interface Props {
  stripePromise: Promise<Stripe | null>;
  onSaved: () => void;
  onCancel?: () => void;
  // When provided (admin flow), creates the SetupIntent against this client.
  clientId?: number;
}

export default function PaymentMethodForm({ stripePromise, onSaved, onCancel, clientId }: Props) {
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiRequest("POST", "/api/stripe/setup-intent", clientId ? { clientId } : {});
        const json = await res.json();
        if (!cancelled) setClientSecret(json.clientSecret);
      } catch (err: any) {
        if (!cancelled) setError(err.message || "Couldn't start card entry");
      }
    })();
    return () => { cancelled = true; };
  }, [clientId]);

  if (error) {
    return <p className="text-sm text-destructive">{error}</p>;
  }

  if (!clientSecret) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
        <Loader2 className="h-4 w-4 animate-spin" /> Preparing secure card entry…
      </div>
    );
  }

  const options: StripeElementsOptions = {
    clientSecret,
    appearance: {
      // Match the app's shadcn theme. Stripe reads these CSS variables at
      // mount time, so if the user toggles dark mode after the form opens
      // the colors won't update until re-open — acceptable for this flow.
      theme: "stripe",
      variables: {
        colorPrimary: "hsl(var(--primary))" as any,
        colorBackground: "hsl(var(--background))" as any,
        colorText: "hsl(var(--foreground))" as any,
        colorDanger: "hsl(var(--destructive))" as any,
        fontFamily: "ui-sans-serif, system-ui, sans-serif",
        borderRadius: "8px",
      },
    },
  };

  return (
    <Elements stripe={stripePromise} options={options}>
      <InnerForm onSaved={onSaved} onCancel={onCancel} clientId={clientId} />
    </Elements>
  );
}

function InnerForm({ onSaved, onCancel, clientId }: { onSaved: () => void; onCancel?: () => void; clientId?: number }) {
  const stripe = useStripe();
  const elements = useElements();
  const [submitting, setSubmitting] = useState(false);
  const { toast } = useToast();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!stripe || !elements) return;
    setSubmitting(true);
    // confirmSetup returns the SetupIntent inline when redirect: 'if_required'
    // so we can grab the payment_method ID without a page bounce.
    const { error, setupIntent } = await stripe.confirmSetup({
      elements,
      confirmParams: {
        return_url: window.location.href,
      },
      redirect: "if_required",
    });
    if (error) {
      setSubmitting(false);
      toast({ title: "Card not saved", description: error.message, variant: "destructive" });
      return;
    }
    if (setupIntent?.payment_method) {
      try {
        await apiRequest("POST", "/api/stripe/set-default-payment-method", {
          paymentMethodId: setupIntent.payment_method,
          ...(clientId ? { clientId } : {}),
        });
        toast({ title: "Card saved", description: "Autopay is now active." });
        onSaved();
      } catch (err: any) {
        toast({ title: "Card saved but couldn't set as default", description: err.message, variant: "destructive" });
      }
    }
    setSubmitting(false);
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <PaymentElement />
      <div className="flex justify-end gap-2">
        {onCancel && <Button type="button" variant="outline" onClick={onCancel} disabled={submitting}>Cancel</Button>}
        <Button type="submit" disabled={!stripe || !elements || submitting}>
          {submitting ? <><Loader2 className="h-4 w-4 animate-spin mr-2" />Saving…</> : "Save card"}
        </Button>
      </div>
    </form>
  );
}
