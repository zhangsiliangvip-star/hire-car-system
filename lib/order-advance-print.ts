import type { OrderAdvanceExport } from "@/lib/driver/order-advance-export";

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]!);
}

export function buildOrderAdvancePrintHtml(data: OrderAdvanceExport) {
  const amount = (value: number | bigint) => value.toLocaleString("ja-JP");
  const total = (category: "company" | "trip") =>
    data.items.filter(item => item.category === category).reduce((sum, item) => sum + BigInt(item.amount), BigInt(0));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>立替明細</title><style>
    @page { size: A4 portrait; margin: 10mm; }
    * { box-sizing: border-box; } body { margin: 0; color: #172033; font: 12px Arial, "Microsoft YaHei", sans-serif; }
    .sheet, .content { width: 190mm; } h1 { font-size: 22px; text-align: center; }
    .meta { line-height: 1.8; overflow-wrap: anywhere; } table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    th, td { border: 1px solid #bac3cd; padding: 6px 4px; overflow-wrap: anywhere; }
    th { background: #edf1f5; } tr { break-inside: avoid; } .number { text-align: right; }
    .notes { margin-top: 12px; line-height: 1.7; }
  </style></head><body><div class="sheet"><article class="content expand-pages">
    <h1>訂単立替明細</h1><div class="meta">訂単：${escapeHtml(data.orderName || "未填写")}<br>
    用車期間：${escapeHtml(data.startDate)} ～ ${escapeHtml(data.endDate)}<br>
    出発：${escapeHtml(data.pickup || "未填写")}　到着：${escapeHtml(data.destination || "未填写")}</div>
    <table><colgroup><col style="width:13%"><col style="width:14%"><col style="width:18%">
    <col style="width:12%"><col style="width:28%"><col style="width:15%"></colgroup>
    <thead><tr><th>日期</th><th>運転士</th><th>車両</th><th>类别</th><th>明細</th><th>金额 JPY</th></tr></thead>
    <tbody>${data.items.map(item => `<tr><td>${escapeHtml(item.date)}</td><td>${escapeHtml(item.driver)}</td>
    <td>${escapeHtml([item.vehicle, item.vehiclePlate].filter(Boolean).join(" / ") || "未填写")}</td>
    <td>${item.category === "company" ? "社報" : "旅報"}</td><td>${escapeHtml(item.detail)}${item.legacyAutoApproved ? " ※" : ""}</td>
    <td class="number">${amount(item.amount)}</td></tr>`).join("")}</tbody></table>
    <p class="notes">社報合计：¥${amount(total("company"))}　旅報合计：¥${amount(total("trip"))}<br>
    仅包含已确认的立替，未包含小票照片。※ 此记录未记载审核人，可能为历史自动入账。</p>
  </article></div></body></html>`;
}
