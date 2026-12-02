"use client";

import { useEffect, useState } from "react";
import { formatAuditTime } from "@/lib/audit";
import { buildApiErrorMessage, readJsonSafely } from "@/lib/api-client";
import { advanceHistorySchema, type AdvanceHistory } from "@/lib/driver/advance-history";

type Snapshot = AdvanceHistory["rows"][number]["after"];
const statuses = { pending: "待审核", approved: "已确认", rejected: "已退回", deleted: "已削除" } as const;
const categories = { company: "社報立替", trip: "旅報立替" } as const;

function statusLabel(value: Snapshot) {
  return value.status === "rejected" && value.note.includes("转移全部明细") ? "已转出" : statuses[value.status];
}

function SnapshotDetails({ value }: { value: Snapshot }) {
  return <div className="space-y-1">
    <p>{categories[value.category]} · {statusLabel(value)} · 版本 {value.version}</p>
    {value.items.length ? <ul className="space-y-1">{value.items.map(item =>
      <li key={item.id} className="break-words">{item.detail} · ¥{item.amount.toLocaleString("ja-JP")}
        {item.receiptCount > 0 ? ` · 小票 ${item.receiptCount} 张` : ""}</li>)}</ul> : <p>无明细</p>}
    {value.note && <p className="break-words">备注：{value.note}</p>}
  </div>;
}

export function AdvanceReviewHistory({ regionId, initialMonth }: { regionId: string; initialMonth: string }) {
  const [month, setMonth] = useState(initialMonth);
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<AdvanceHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true); setResult(null); setError("");
      try {
        const params = new URLSearchParams({ month, page: String(page) });
        if (regionId) params.set("region", regionId);
        const response = await fetch(`/api/admin/advance-history?${params}`, { signal: controller.signal });
        const payload = await readJsonSafely(response);
        if (!response.ok) throw new Error(buildApiErrorMessage(response, payload, "读取审核記録失败。"));
        const parsed = advanceHistorySchema.parse(payload);
        if (!controller.signal.aborted) setResult(parsed);
      } catch (cause) {
        if (controller.signal.aborted) return;
        console.error("Advance review history load failed.", cause instanceof Error ? cause.name : "UnknownError");
        setError("无法读取立替审核記録，請重新读取。");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [month, page, regionId, revision]);

  return <div className="p-4 md:p-6">
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-lg font-bold">立替审核記録</h2>
      <button type="button" disabled={loading} onClick={() => setRevision(value => value + 1)}
        className="rounded border bg-white px-3 py-2 text-sm disabled:opacity-50">重新读取</button>
    </div>
    <p className="mb-4 text-sm text-gray-600">仅管理员可查看。按服务月份和顶部地域筛选，时间为日本时间。
      类别转换可能产生多条記録；历史記録如无法确定操作前内容，会明确标注。小票仅显示数量，不展示照片。
      訂単削除时，其相关申報审核記録也会被削除。</p>
    <label className="mb-4 block text-sm">服务月份
      <input type="month" value={month} className="ml-2 rounded border bg-white px-3 py-2"
        onChange={event => { if (event.target.value) { setMonth(event.target.value); setPage(1); } }} />
    </label>
    {loading && <p role="status" className="text-sm text-gray-600">正在读取审核記録…</p>}
    {error && <p role="alert" className="rounded border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p>}
    {result && <>
      {!result.rows.length && <p className="rounded border bg-white p-4 text-sm text-gray-500">本月没有立替审核記録。</p>}
      <div className="space-y-3">{result.rows.map(row => <article key={row.id} className="rounded border bg-white p-4">
        <div className="flex flex-wrap justify-between gap-2 text-sm">
          <h3 className="font-semibold">{row.orderName || "未填写"} · {row.date} · {row.driver}</h3>
          <span className="text-gray-600">{formatAuditTime(row.occurredAt)}</span>
        </div>
        <p className="mt-1 text-sm text-gray-600">操作人：{row.actor}{row.actorHistorical ? "（历史記録，显示当前账号名称）" : ""}
          {" · "}操作后：{statusLabel(row.after)}</p>
        <div className="mt-3 grid gap-3 text-sm md:grid-cols-2">
          <section className="rounded bg-gray-50 p-3" aria-label="操作前">
            <h4 className="mb-1 font-semibold">操作前</h4>
            {!row.beforeKnown ? <p>历史記録不足，无法确定操作前内容。</p> :
              row.before ? <SnapshotDetails value={row.before} /> : <p>首次记录，无之前内容（可能由申報或类别转换产生）。</p>}
          </section>
          <section className="rounded bg-blue-50 p-3" aria-label="操作后">
            <h4 className="mb-1 font-semibold">操作后</h4>
            <SnapshotDetails value={row.after} />
          </section>
        </div>
      </article>)}</div>
      <div className="mt-4 flex items-center justify-end gap-3 text-sm">
        <button type="button" disabled={page === 1} onClick={() => setPage(value => value - 1)}
          className="rounded border bg-white px-3 py-2 disabled:opacity-40">上一页</button>
        <span>第 {page} 页 · 每页最多50条</span>
        <button type="button" disabled={!result.hasNext} onClick={() => setPage(value => value + 1)}
          className="rounded border bg-white px-3 py-2 disabled:opacity-40">下一页</button>
      </div>
    </>}
  </div>;
}
