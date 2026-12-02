import type { OrderAdvanceExport } from "@/lib/driver/order-advance-export";

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]!);
}

export function buildOrderAdvancePrintHtml(data: OrderAdvanceExport, date: string) {
  const amount = (value: number | bigint) => value.toLocaleString("ja-JP");
  const items = data.items.filter(item => item.date === date);
  if (!items.length) throw new Error("当天没有已确认的立替明细，无法导出。");
  const totals = { company: BigInt(0), trip: BigInt(0) };
  const groups = new Map<string, { driver: string; vehicle: string; vehiclePlate: string;
    items: OrderAdvanceExport["items"] }>();
  for (const item of [...items].sort((a, b) => a.driver.localeCompare(b.driver, "ja"))) {
    totals[item.category] += BigInt(item.amount);
    const key = JSON.stringify([item.driver, item.vehicle, item.vehiclePlate]);
    const group = groups.get(key) ?? { driver: item.driver, vehicle: item.vehicle,
      vehiclePlate: item.vehiclePlate, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  const orderedGroups = [...groups.values()];
  const groupLabel = (group: (typeof orderedGroups)[number], includeLabels = true) => {
    const vehicle = [group.vehicle, group.vehiclePlate].filter(Boolean).join(" / ") || "未填写車両";
    return `${includeLabels ? "運転士：" : ""}${escapeHtml(group.driver || "未填写運転士")}　${includeLabels ? "車両：" : ""}${escapeHtml(vehicle)}`;
  };
  let number = 0;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>立替明細</title><style>
    @page { size: A4 portrait; margin: 5mm 10mm 10mm; }
    * { box-sizing: border-box; } body { margin: 0; color: #172033; font: 14px Arial, "Microsoft YaHei", sans-serif; }
    .sheet, .content { width: 190mm; }
    .meta { font-size: 15px; font-weight: bold; line-height: 1.4; overflow-wrap: anywhere; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    th, td { padding: 2px 4px; overflow-wrap: anywhere; vertical-align: middle; }
    th:nth-child(6), td:nth-child(6) { border-left: 1px solid #bac3cd; }
    .gap { padding: 0; }
    tr { break-inside: avoid; } .number { text-align: center; font-size: 14px; }
    .index { white-space: nowrap; font-size: 12px; }
    .group { margin-top: 5px; } .group h2 { font-size: 16px; margin: 0; }
    .totals { margin-top: 4px; font-size: 15px; line-height: 1.5; font-weight: bold; }
    .notes { margin: 4px 0 0; line-height: 1.3; font-size: 12px; }
  </style></head><body><div class="sheet"><article class="content expand-pages">
    <header class="meta">訂単立替明細　来源：${escapeHtml(data.orderSource || "未填写")}　
    ${escapeHtml(date)}　${groupLabel(orderedGroups[0], false)}</header>
    ${orderedGroups.map((group, groupIndex) => {
    const cells = (item: OrderAdvanceExport["items"][number] | undefined) => item
      ? `<td class="index">${++number}.</td><td>${escapeHtml(item.detail)}${item.legacyUnverified ? " †" : item.legacyAutoApproved ? " ※" : ""}</td>
        <td class="number">${amount(item.amount)}</td><td>${item.category === "company" ? "社報" : "旅報"}</td>`
      : "<td></td><td></td><td></td><td></td>";
    const rows = Array.from({ length: Math.ceil(group.items.length / 2) }, (_, index) =>
      `<tr>${cells(group.items[index * 2])}<td class="gap"></td><td class="gap"></td>${cells(group.items[index * 2 + 1])}</tr>`).join("");
    return `<section class="group">
    ${groupIndex ? `<h2>${groupLabel(group)}</h2>` : ""}
    <table><colgroup><col style="width:5.5%"><col style="width:17.5%"><col style="width:19%"><col style="width:6.5%">
    <col style="width:1.5%"><col style="width:1.5%">
    <col style="width:5.5%"><col style="width:17.5%"><col style="width:19%"><col style="width:6.5%"></colgroup>
    <thead><tr><th>序</th><th>条目</th><th>金额（JPY）</th><th>类别</th><th class="gap"></th><th class="gap"></th>
    <th>序</th><th>条目</th><th>金额（JPY）</th><th>类别</th></tr></thead>
    <tbody>${rows}</tbody></table></section>`;
    }).join("")}
    <div class="totals">当日社報合计：¥${amount(totals.company)}　当日旅報合计：¥${amount(totals.trip)}<br>
    当日总计：¥${amount(totals.company + totals.trip)}</div>
    <p class="notes">
    仅包含已确认的立替明细，未包含小票照片；明细合计不一定等于后台账目。※ 此记录未记载审核人，可能为历史自动入账。
    ${items.some(item => item.legacyUnverified) ? "<br>† 历史确认：保留司机申報金额，可能与后台账目不同；以后台账目为准。" : ""}</p>
  </article></div></body></html>`;
}
