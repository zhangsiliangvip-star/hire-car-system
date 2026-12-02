"use client";

import { useRef, useState } from "react";
import { orderAdvanceExportSchema } from "@/lib/driver/order-advance-export";
import { renderPaymentDocumentPdf } from "@/lib/driver-wage-download";
import { saveBlob } from "@/lib/driver-payment-download";
import { buildOrderAdvancePrintHtml } from "@/lib/order-advance-print";

export function OrderAdvanceExportButton({ orderId, date, blocked }: { orderId: string; date: string; blocked: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  async function download() {
    if (lock.current || blocked) return;
    lock.current = true; setBusy(true); setError("");
    try {
      const response = await fetch(`/api/order-advance-export?orderId=${encodeURIComponent(orderId)}`, { cache: "no-store" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "无法读取立替明细。");
      const data = orderAdvanceExportSchema.parse(result);
      const items = data.items.filter(item => item.date === date);
      if (!items.length) { setError("当天没有已确认的立替明细，无法导出。"); return; }
      if (data.pendingCount && !window.confirm(`本訂単还有 ${data.pendingCount} 份待审核申報，不会包含在 PDF 中。继续导出已确认明细？`)) return;
      if (items.some(item => item.legacyUnverified) &&
        !window.confirm("PDF 包含历史确认的司机申報，金额可能与后台账目不同；以后台账目为准。继续导出？")) return;
      const blob = await renderPaymentDocumentPdf(buildOrderAdvancePrintHtml(data, date), { minimumFinalPageSpaceMm: 130, topMarginMm: 5 });
      const name = (data.orderName || "訂単").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "") || "訂単";
      saveBlob(blob, `${name}-${date}-立替明細.pdf`);
    } catch (cause) {
      console.error("Order advance PDF export failed.", cause instanceof Error ? cause.name : "UnknownError");
      setError(cause instanceof Error ? cause.message : "PDF 导出失败，請重试。");
    } finally { lock.current = false; setBusy(false); }
  }
  return <div>
    <button type="button" disabled={blocked || busy} className="rounded bg-blue-100 px-3 py-1 text-sm text-blue-800 disabled:opacity-50"
      aria-label={`导出 ${date} 立替明细 PDF`}
      onClick={() => void download()}>{busy ? "正在生成 PDF…" : "导出当天立替 PDF"}</button>
    {error && <p role="alert" className="mt-1 text-sm text-red-700">{error}</p>}
  </div>;
}
