import { useEffect, useRef } from "react";
import { useMutation } from "@tanstack/react-query";

import { fundingApi, type FundingRecord } from "../api/endpoints";
import { formatTreasuryAmount } from "../lib/format";
import { ModalDialog } from "./ui";

export function FundingReceiptDialog({ entry, canShare, onClose }: {
  entry: FundingRecord;
  canShare: boolean;
  onClose: () => void;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const trigger = document.activeElement;
    closeButton.current?.focus();
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("keydown", closeOnEscape);
      if (trigger instanceof HTMLElement) trigger.focus();
    };
  }, [onClose]);

  const download = useMutation({
    mutationFn: () => fundingApi.downloadReceipt(entry.id),
    onSuccess: (pdf) => {
      const url = URL.createObjectURL(pdf);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${entry.receipt_number}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
  });
  const share = useMutation({ mutationFn: () => fundingApi.shareReceipt(entry.id) });
  const isExpense = entry.flow_direction === "outflow";
  const title = isExpense ? "Expense receipt" : "Payment receipt";
  const subject = `${title} ${entry.receipt_number}`;
  const message = `${subject} from ${entry.university_name}\r\n\r\n${share.data || ""}`;

  return (
    <ModalDialog open onClose={onClose} className="max-w-xl">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="funding-receipt-title"
        className="space-y-5"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="eyebrow">{entry.receipt_number}</p>
            <h3 id="funding-receipt-title" className="mt-1 text-xl font-semibold text-slate-950">{title}</h3>
          </div>
          <button className="secondary-button" type="button" onClick={onClose} ref={closeButton}>Close</button>
        </div>

        <div className="rounded-xl border border-slate-200 bg-[#f5f7fc] p-4">
          <p className="text-sm font-semibold text-slate-900">{entry.university_name}</p>
          <p className="mt-1 text-sm text-slate-600">{isExpense ? "Paid to" : "Received from"} {entry.source_name}</p>
          <p className="mt-3 text-2xl font-semibold text-[#12243f]">{formatTreasuryAmount(entry.amount, entry.currency)}</p>
        </div>

        <div className="flex flex-wrap gap-2">
          <button className="primary-button disabled:opacity-60" type="button" disabled={download.isPending} onClick={() => download.mutate()}>
            {download.isPending ? "Preparing PDF…" : "Download PDF"}
          </button>
          {canShare && !share.data && (
            <button className="secondary-button disabled:opacity-60" type="button" disabled={share.isPending} onClick={() => share.mutate()}>
              {share.isPending ? "Preparing link…" : "Share receipt"}
            </button>
          )}
          {canShare && share.data && (
            <>
              <a className="secondary-button" href={`https://wa.me/?text=${encodeURIComponent(message)}`} target="_blank" rel="noopener noreferrer">WhatsApp</a>
              <a className="secondary-button" href={`mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}`}>Email</a>
            </>
          )}
        </div>
        {canShare && share.data && <p className="text-xs text-slate-600">Anyone with the link can view the PDF for 30 days, or until this entry is edited or deleted.</p>}
        {download.isError && <p role="alert" className="text-sm text-rose-700">Could not download the receipt. Try again.</p>}
        {share.isError && <p role="alert" className="text-sm text-rose-700">Could not create a receipt link. Try again.</p>}
      </div>
    </ModalDialog>
  );
}
