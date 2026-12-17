import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCard } from "lucide-react";
import { useToast } from "../components/toast";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { useCanRequest } from "../lib/can";

type SavedCardResponse = {
  data: {
    brand: string;
    last4: string;
    expMonth: number | null;
    expYear: number | null;
    savedAt: string;
  } | null;
  autoBill: { enabled: boolean; stripeReady: boolean };
};

function cardName(brand: string, last4: string): string {
  const b = brand && brand !== "card" ? brand.charAt(0).toUpperCase() + brand.slice(1) : "Card";
  return last4 ? `${b} ending ${last4}` : b;
}

/**
 * The client's saved card for automatic billing (brand, last 4, expiry), with Remove. Shown when a
 * card is saved or one of the client's recurring templates charges a saved card.
 */
export function SavedCardBar({ clientSourceId }: { clientSourceId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const [removing, setRemoving] = useState(false);
  const path = `/api/clients/${encodeURIComponent(clientSourceId)}/saved-card`;
  const canRead = can("GET", path);
  const q = useQuery({
    enabled: canRead,
    queryKey: ["saved-card", clientSourceId],
    queryFn: () => apiGet<SavedCardResponse>(path),
  });
  if (!canRead || !q.data) return null;
  const { data: card, autoBill } = q.data;
  if (!card && !autoBill.enabled) return null;

  if (!card) {
    return (
      <div className="saved-card-bar" role="status">
        <span>
          <CreditCard size={15} aria-hidden /> Automatic billing is on, but no card is saved yet.{" "}
          {autoBill.stripeReady
            ? "The client's card is saved the next time they pay one of their invoices online."
            : "Set up Stripe in Settings → Payments so clients can pay online and save a card."}
        </span>
      </div>
    );
  }

  const name = cardName(card.brand, card.last4);
  const expires =
    card.expMonth && card.expYear
      ? `expires ${String(card.expMonth).padStart(2, "0")}/${String(card.expYear).slice(-2)}`
      : "";
  const remove = async () => {
    if (
      !window.confirm(
        `Remove the ${name}? Recurring invoices will go out with a pay link until the client pays online again.`,
      )
    )
      return;
    setRemoving(true);
    try {
      await apiSend(path, "DELETE");
      await qc.invalidateQueries({ queryKey: ["saved-card", clientSourceId] });
      toast("Saved card removed", "success");
    } catch (err) {
      toast(errorMessage(err, "Couldn't remove the card"), "error");
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="saved-card-bar" role="status">
      <span>
        <CreditCard size={15} aria-hidden /> Saved card: <strong>{name}</strong>
        {expires ? ` (${expires})` : ""}
        {autoBill.enabled
          ? ". Recurring invoices set to auto-bill are charged to it."
          : ". No recurring template charges it right now."}
      </span>
      {can("DELETE", path) ? (
        <button type="button" className="btn sm" onClick={remove} disabled={removing}>
          {removing ? "Removing…" : "Remove card"}
        </button>
      ) : null}
    </div>
  );
}
