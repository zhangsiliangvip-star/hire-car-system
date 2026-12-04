"use client";

import { useEffect, useState } from "react";
import { z } from "zod";
import { auditChanges, auditTableNames, auditTables, formatAuditTime, type AuditLog, type AuditValue } from "@/lib/audit";
import { buildApiErrorMessage, readJsonSafely } from "@/lib/api-client";
import type { Region } from "@/lib/domain";

const pageSchema = z.object({
  logs: z.array(z.object({
    id: z.string().uuid(), occurred_at: z.string(), actor_id: z.string().uuid().nullable(),
    actor_name: z.string(), region_id: z.string().uuid().nullable(),
    table_name: z.enum(auditTableNames), record_id: z.string().uuid(), record_label: z.string(),
    action: z.enum(["INSERT", "UPDATE", "DELETE", "RESTORE"]),
    before_data: z.record(z.string(), z.json()).nullable(),
    after_data: z.record(z.string(), z.json()).nullable(),
    recovery_id: z.string().uuid().nullable(),
    recovery_expires_at: z.string().nullable(),
    restored_from_log_id: z.string().uuid().nullable(),
    recovery_status: z.enum(["available", "expired", "restored", "unavailable"]).nullable(),
  })),
  hasNext: z.boolean(), page: z.number().int(),
});

const actionLabels = { INSERT: "新增", UPDATE: "修改", DELETE: "削除", RESTORE: "恢复" } as const;
type AuditHistoryLog = AuditLog & {
  recovery_status: "available" | "expired" | "restored" | "unavailable" | null;
};

function displayValue(value: AuditValue | undefined) {
  if (value === undefined) return "（不存在）";
  if (value === null) return "（空值）";
  if (value === "") return "（空白）";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

export function AuditHistory({ regions, regionId }: { regions: Region[]; regionId: string }) {
  const [filters, setFilters] = useState({
    table: "", action: "", actor: "", region: regionId, start: "", end: "", record: "", page: 1,
  });
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ logs: AuditHistoryLog[]; hasNext: boolean } | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [pendingRestore, setPendingRestore] = useState<AuditHistoryLog | null>(null);
  const [restorePassword, setRestorePassword] = useState("");
  const [restoreError, setRestoreError] = useState("");
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setError("");
      setResult(null);
      try {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(filters)) {
          if (value !== "") params.set(key, String(value));
        }
        const response = await fetch(`/api/admin/audit?${params}`, { signal: controller.signal });
        const payload = await readJsonSafely(response);
        if (!response.ok) throw new Error(buildApiErrorMessage(response, payload, "读取操作記録失败。"));
        const parsed = pageSchema.safeParse(payload);
        if (!parsed.success) throw new Error("服务器返回的操作記録格式不正确。");
        if (!controller.signal.aborted) setResult(parsed.data);
      } catch (caught) {
        if (controller.signal.aborted) return;
        console.error("Failed to load audit history.", caught);
        setError(caught instanceof Error ? caught.message : "读取操作記録失败。");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [filters, refresh]);

  function changeFilter(key: Exclude<keyof typeof filters, "page">, value: string) {
    setFilters((previous) => ({ ...previous, [key]: value, page: 1 }));
  }

  async function restoreRecord() {
    if (!pendingRestore || restoring) return;
    setRestoring(true);
    setRestoreError("");
    try {
      const response = await fetch("/api/admin/audit/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auditLogId: pendingRestore.id, deletePassword: restorePassword }),
      });
      const payload = await readJsonSafely(response);
      if (!response.ok) {
        throw new Error(buildApiErrorMessage(response, payload, "恢复記録失败。"));
      }
      setPendingRestore(null);
      setRestorePassword("");
      setRefresh(value => value + 1);
    } catch (caught) {
      console.error("Failed to restore audit record.", caught);
      setRestoreError(caught instanceof Error ? caught.message : "恢复記録失败。");
    } finally {
      setRestoring(false);
    }
  }

  const controlClass = "mt-1 block w-full rounded border bg-white px-3 py-2 text-sm";

  return (
    <div className="p-4 md:p-6">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="text-lg font-bold">操作記録</h2>
        <button type="button" onClick={() => setRefresh((value) => value + 1)}
          disabled={loading} className="rounded border bg-white px-3 py-2 text-sm disabled:opacity-50">
          重新读取
        </button>
      </div>
      <p className="mb-4 text-sm text-gray-600">
        仅管理员可查看。記録启用后的業務新增、修改、削除及請求書编号分配；相同内容重复保存不产生記録。
        時間均为日本時間。歴史操作无法补查；印章只記録图片指纹，不保留图片副本。
      </p>
      <div className="mb-4 grid gap-3 rounded border bg-white p-4 sm:grid-cols-2 xl:grid-cols-4">
        <label className="text-sm">業務类型
          <select value={filters.table} onChange={(event) => changeFilter("table", event.target.value)} className={controlClass}>
            <option value="">全部業務</option>
            {Object.entries(auditTables).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        <label className="text-sm">操作
          <select value={filters.action} onChange={(event) => changeFilter("action", event.target.value)} className={controlClass}>
            <option value="">全部操作</option>
            {Object.entries(actionLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        <label className="text-sm">操作人
          <input value={filters.actor} maxLength={200} placeholder="用户姓名"
            onChange={(event) => changeFilter("actor", event.target.value)} className={controlClass} />
        </label>
        <label className="text-sm">地域
          <select value={filters.region} onChange={(event) => changeFilter("region", event.target.value)} className={controlClass}>
            <option value="">全部地域</option>
            {regions.map((region) => <option key={region.id} value={region.id}>{region.name}</option>)}
          </select>
        </label>
        <label className="text-sm">开始日期
          <input type="date" value={filters.start} onChange={(event) => changeFilter("start", event.target.value)} className={controlClass} />
        </label>
        <label className="text-sm">结束日期
          <input type="date" value={filters.end} onChange={(event) => changeFilter("end", event.target.value)} className={controlClass} />
        </label>
        <label className="text-sm sm:col-span-2">記録编号（精确查询，可从下方記録复制）
          <input value={filters.record} placeholder="UUID" onChange={(event) => changeFilter("record", event.target.value)} className={controlClass} />
        </label>
      </div>
      {error && <p role="alert" className="mb-4 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p>}
      {loading && <p role="status" className="mb-4 text-sm text-gray-600">正在读取操作記録…</p>}
      {result && (
        <>
          {result.logs.length === 0 && <p className="rounded border bg-white p-4 text-sm text-gray-500">没有符合条件的操作記録。</p>}
          <div className="space-y-3">
            {result.logs.map((log) => (
              <details key={log.id} className="rounded border bg-white p-4">
                <summary className="cursor-pointer text-sm">
                  <span className="font-semibold">{log.actor_name}</span>
                  {" · "}{actionLabels[log.action]}{" · "}{auditTables[log.table_name]}{" · "}{log.record_label}
                  <span className="ml-3 text-gray-500">
                    {formatAuditTime(log.occurred_at)}{" · "}{regions.find((region) => region.id === log.region_id)?.name ?? "歴史／未知地域"}
                  </span>
                </summary>
                <p className="my-3 break-all text-xs text-gray-500">
                  記録编号：{log.record_id}　操作账号编号：{log.actor_id ?? "系统操作"}
                </p>
                {log.action === "DELETE" && (
                  <div className="mb-3 flex flex-wrap items-center gap-3 text-sm">
                    {log.recovery_status === "available" ? (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setPendingRestore(log);
                            setRestorePassword("");
                            setRestoreError("");
                          }}
                          className="rounded border border-emerald-300 bg-emerald-50 px-3 py-1.5 font-semibold text-emerald-800 hover:bg-emerald-100"
                        >
                          密码确认并恢复
                        </button>
                        {log.recovery_expires_at && (
                          <span className="text-gray-500">
                            可恢复至 {formatAuditTime(log.recovery_expires_at)}
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="text-gray-500">
                        {log.recovery_status === "restored"
                          ? "已恢复"
                          : log.recovery_status === "expired"
                            ? "恢复期限已过"
                            : "此删除记录没有完整的可恢复快照"}
                      </span>
                    )}
                  </div>
                )}
                <div className="overflow-x-auto">
                  <table className="w-full table-fixed text-left text-sm">
                    <thead className="bg-gray-50"><tr><th className="w-1/4 p-2">字段</th><th className="p-2">操作前</th><th className="p-2">操作后</th></tr></thead>
                    <tbody>{auditChanges(log.before_data, log.after_data).map((change) => (
                      <tr key={change.field} className="border-t align-top">
                        <td className="break-words p-2">{change.field}</td>
                        <td className="whitespace-pre-wrap break-words p-2 [overflow-wrap:anywhere]">{displayValue(change.before)}</td>
                        <td className="whitespace-pre-wrap break-words p-2 [overflow-wrap:anywhere]">{displayValue(change.after)}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              </details>
            ))}
          </div>
          <div className="mt-4 flex items-center justify-end gap-3 text-sm">
            <button type="button" disabled={filters.page === 1}
              onClick={() => setFilters((previous) => ({ ...previous, page: previous.page - 1 }))}
              className="rounded border bg-white px-3 py-2 disabled:opacity-40">上一页</button>
            <span>第 {filters.page} 页 · 每页最多50条</span>
            <button type="button" disabled={!result.hasNext}
              onClick={() => setFilters((previous) => ({ ...previous, page: previous.page + 1 }))}
              className="rounded border bg-white px-3 py-2 disabled:opacity-40">下一页</button>
          </div>
        </>
      )}
      {pendingRestore && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4">
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="audit-restore-title"
            className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl"
          >
            <h2 id="audit-restore-title" className="text-lg font-bold">恢复已删除记录</h2>
            <p className="mt-2 text-sm text-gray-600">
              将恢复「{pendingRestore.record_label}」及本次删除的关联数据。若数据已重新建立或关联冲突，系统会拒绝覆盖。
            </p>
            <label htmlFor="audit-restore-password" className="mt-4 block text-sm font-medium">
              删除专用密码
            </label>
            <input
              id="audit-restore-password"
              type="password"
              autoComplete="current-password"
              value={restorePassword}
              onChange={event => setRestorePassword(event.target.value)}
              className="mt-1 block w-full rounded border px-3 py-2"
            />
            {restoreError && <p role="alert" className="mt-3 text-sm text-red-700">{restoreError}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                disabled={restoring}
                onClick={() => {
                  setPendingRestore(null);
                  setRestorePassword("");
                  setRestoreError("");
                }}
                className="rounded border px-3 py-2 text-sm disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={restoring || !restorePassword}
                onClick={() => void restoreRecord()}
                className="rounded bg-emerald-700 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"
              >
                {restoring ? "正在恢复…" : "确认恢复"}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
