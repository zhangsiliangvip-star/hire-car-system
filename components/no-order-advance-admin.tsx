"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import { createClient } from "@/lib/supabase/browser";
import {
  noOrderAdvanceAdminRowWithActorNamesSchema,
  type NoOrderAdvanceAdminRow,
} from "@/lib/driver/no-order-advances";
import type { Driver, Vehicle } from "@/lib/domain";
import { z } from "zod";

const yen = (amount: number) => `¥${amount.toLocaleString("ja-JP")}`;
const statuses = {
  pending: "待审核",
  approved: "已通过",
  rejected: "已驳回",
  canceled: "已取消",
} as const;
const statusColors = {
  pending: "border-amber-300 bg-amber-100 text-amber-900",
  approved: "border-emerald-300 bg-emerald-100 text-emerald-900",
  rejected: "border-rose-300 bg-rose-100 text-rose-900",
  canceled: "border-slate-300 bg-slate-200 text-slate-800",
} as const;

type Props = {
  month: string;
  onMonthChange: (month: string) => void;
  regionId: string | null;
  drivers: Driver[];
  vehicles: Vehicle[];
  readOnly?: boolean;
};

export function NoOrderAdvanceAdmin({ month, onMonthChange, regionId, drivers, vehicles, readOnly = false }: Props) {
  const [date, setDate] = useState("");
  const [driverId, setDriverId] = useState("");
  const [vehicleId, setVehicleId] = useState("");
  const [status, setStatus] = useState("");
  const [rows, setRows] = useState<NoOrderAdvanceAdminRow[]>([]);
  const [revision, setRevision] = useState(0);
  const [busyId, setBusyId] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [receipt, setReceipt] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ month, actorNames: "true" });
    if (regionId) params.set("region", regionId);
    if (date) params.set("date", date);
    if (driverId) params.set("driver", driverId);
    if (vehicleId) params.set("vehicle", vehicleId);
    if (status) params.set("status", status);
    async function load() {
      setLoading(true);
      setError("");
      try {
        const response = await fetch(`/api/admin/no-order-advances?${params}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const result: unknown = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok) {
          const message = result && typeof result === "object" && "error" in result &&
            typeof result.error === "string" ? result.error : "无法读取无订单立替。";
          throw new Error(message);
        }
        setRows(z.array(noOrderAdvanceAdminRowWithActorNamesSchema).parse(result));
      } catch (cause) {
        if (controller.signal.aborted) return;
        console.error("Admin no-order advance load failed.", cause);
        setError(cause instanceof Error ? cause.message : "无法读取无订单立替。");
        setRows([]);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [month, regionId, date, driverId, vehicleId, status, revision]);

  async function mutate(row: NoOrderAdvanceAdminRow, action: "approve" | "reject" | "cancel") {
    if (readOnly) return;
    const note = notes[row.id] ?? "";
    if ((action === "reject" || action === "cancel") && !note.trim()) {
      setError(action === "reject" ? "驳回时请填写审核原因。" : "取消时请填写原因。");
      return;
    }
    if (action === "cancel" && !window.confirm("取消后该笔费用将从工资、支付和车辆成本统计中移除。继续吗？")) return;
    setBusyId(row.id);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/admin/no-order-advances", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "cancel"
          ? { action, id: row.id, expectedVersion: row.version, note }
          : { action: "review", id: row.id, expectedVersion: row.version,
            decision: action === "approve" ? "approved" : "rejected", note }),
      });
      const result: unknown = await response.json();
      if (!response.ok) {
        const message = result && typeof result === "object" && "error" in result &&
          typeof result.error === "string" ? result.error : "操作未完成，请刷新核对。";
        throw new Error(message);
      }
      setNotice(action === "approve" ? "已审核通过，费用将计入统计。" :
        action === "reject" ? "已驳回，司机可修改后重新提交。" : "已取消并从相关统计中移除。");
      setRevision(value => value + 1);
    } catch (cause) {
      console.error("Admin no-order advance update failed.", cause);
      setError(cause instanceof Error ? cause.message : "操作失败，请刷新核对。");
    } finally {
      setBusyId("");
    }
  }

  async function openReceipt(path: string) {
    try {
      const { data, error: signingError } = await createClient().storage
        .from("driver-no-order-advance-receipts")
        .createSignedUrl(path, 60);
      if (signingError || !data) throw new Error("小票读取失败，请重试。");
      setReceipt(data.signedUrl);
    } catch (cause) {
      console.error("Admin no-order receipt read failed.", cause);
      setError(cause instanceof Error ? cause.message : "小票读取失败。");
    }
  }

  return <section className="p-4 md:p-6" aria-label="无订单立替审核与明细">
    <div className="mb-4">
      <h2 className="text-lg font-bold">无订单立替</h2>
      <p className="mt-1 text-sm text-slate-600">审核通过的费用会计入司机给料、支付管理及车辆月度成本，不进入预约管理。</p>
    </div>
    <div className="mb-4 flex flex-wrap gap-3 rounded-xl border bg-white p-3 text-sm">
      <label>月份<input aria-label="无订单立替月份" type="month" value={month}
        onChange={event => {
          if (!event.target.value) return;
          onMonthChange(event.target.value);
          setDate("");
        }} className="ml-2 rounded border p-2" /></label>
      <label>日期<select aria-label="筛选日期" value={date} onChange={event => setDate(event.target.value)}
        className="ml-2 rounded border bg-white p-2">
        <option value="">整月</option>
        {Array.from({ length: new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate() },
          (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`).map(day =>
          <option key={day} value={day}>{day}</option>)}
      </select></label>
      <label>司机<select aria-label="筛选司机" value={driverId} onChange={event => setDriverId(event.target.value)}
        className="ml-2 rounded border bg-white p-2">
        <option value="">全部司机</option>
        {drivers.map(driver => <option key={driver.id} value={driver.id}>{driver.name}</option>)}
      </select></label>
      <label>车辆<select aria-label="筛选车辆" value={vehicleId} onChange={event => setVehicleId(event.target.value)}
        className="ml-2 rounded border bg-white p-2">
        <option value="">全部车辆</option>
        {vehicles.map(vehicle => <option key={vehicle.id} value={vehicle.id}>{vehicle.name} · {vehicle.plate}</option>)}
      </select></label>
      <label>审核状态<select aria-label="筛选审核状态" value={status} onChange={event => setStatus(event.target.value)}
        className="ml-2 rounded border bg-white p-2">
        <option value="">全部状态</option>
        {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
    </div>
    {error && <p className="mb-3 text-sm text-red-600" role="alert">{error}</p>}
    {notice && <p className="mb-3 text-sm text-emerald-700" role="status">{notice}</p>}
    {loading ? <p className="rounded border bg-white p-6 text-slate-500">正在读取明细…</p> :
      !rows.length ? <p className="rounded border bg-white p-6 text-slate-500">当前筛选没有无订单立替记录。</p> :
      <div className="space-y-4">{rows.map(row => {
        const total = row.items.reduce((sum, item) => sum + item.amount, 0);
        return <article key={row.id} className={`rounded-xl border p-4 shadow-sm ${
          row.status === "canceled" ? "border-slate-300 bg-slate-100" : "bg-white"
        }`}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="font-semibold">{row.driverName} · {row.serviceDate} · {row.vehicleName}（{row.vehiclePlate}）</h3>
              <p className="mt-1 text-sm text-slate-600">{row.companyName || "无所属会社"} ·
                <span className={`ml-1 inline-block rounded-full border px-2 py-0.5 font-semibold ${statusColors[row.status]}`}>
                  {statuses[row.status]}</span> · 版本 {row.version}</p>
            </div>
            <strong className="text-lg tabular-nums">{yen(total)}</strong>
          </div>
          {row.reviewNote && <p className="mt-2 text-sm text-rose-700">审核意见：{row.reviewNote}</p>}
          {row.cancelNote && <p className="mt-2 text-sm text-slate-600">取消原因：{row.cancelNote}</p>}
          <div className="mt-3 overflow-x-auto">
            <table className="management-table w-full min-w-[560px] text-sm">
              <thead><tr>{["费用条目", "金额（JPY）", "小票"].map(label =>
                <th key={label} className="px-3 py-2 text-left">{label}</th>)}</tr></thead>
              <tbody>{row.items.map(item => <tr key={item.id} className="border-t">
                <td className="px-3 py-2">{item.detail}</td>
                <td className="px-3 py-2 text-right tabular-nums">{yen(item.amount)}</td>
                <td className="px-3 py-2"><button type="button" className="text-blue-700 hover:underline"
                  onClick={() => void openReceipt(item.receipt)}>查看小票</button></td>
              </tr>)}</tbody>
              <tfoot><tr className="border-t font-semibold"><td className="px-3 py-2">合计</td>
                <td className="px-3 py-2 text-right tabular-nums">{yen(total)}</td><td /></tr></tfoot>
            </table>
          </div>
          <details className="mt-3">
            <summary className="cursor-pointer text-sm text-slate-600">审核及修改历史（{row.events.length}）</summary>
            <ol className="mt-2 space-y-2 border-l pl-4 text-sm">
              {row.events.map((event, index) => {
                const eventStatus = event.snapshot.status;
                const eventNote = event.snapshot.review_note ?? event.snapshot.cancel_note;
                const eventItems = Array.isArray(event.snapshot.items)
                  ? event.snapshot.items.filter((item): item is Record<string, unknown> =>
                    item !== null && typeof item === "object" && !Array.isArray(item))
                  : [];
                return <li key={`${event.occurredAt}-${index}`} className="text-slate-600">
                  <span>{new Date(event.occurredAt).toLocaleString("ja-JP")} ·
                    {typeof eventStatus === "string" ? ` ${statuses[eventStatus as keyof typeof statuses] ?? eventStatus}` : " 状态更新"}</span>
                  {typeof eventNote === "string" && eventNote && <p>备注：{eventNote}</p>}
                  {eventItems.length > 0 && <ul className="mt-1 list-disc pl-5">
                    {eventItems.map((item, itemIndex) => <li key={`${String(item.id ?? itemIndex)}`}>
                      {typeof item.detail === "string" ? item.detail : "费用条目"}
                      {typeof item.amount === "number" ? ` · ${yen(item.amount)}` : ""}
                    </li>)}
                  </ul>}
                  <span className="block text-xs">操作人：{event.actorName}
                    {event.actorId && event.actorName !== "未知账号" ? "（当前名称）" : ""}</span>
                </li>;
              })}
            </ol>
          </details>
          {row.status === "pending" && !readOnly && <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="min-w-[220px] flex-1 text-sm">审核意见（驳回必填）
              <textarea value={notes[row.id] ?? ""} maxLength={500} disabled={busyId === row.id}
                onChange={event => setNotes(current => ({ ...current, [row.id]: event.target.value }))}
                className="mt-1 min-h-20 w-full rounded border p-2" />
            </label>
            <button type="button" disabled={Boolean(busyId)} onClick={() => void mutate(row, "approve")}
              className="rounded bg-emerald-700 px-4 py-2 text-white disabled:opacity-50">
              {busyId === row.id ? "处理中…" : "审核通过"}</button>
            <button type="button" disabled={Boolean(busyId)} onClick={() => void mutate(row, "reject")}
              className="rounded bg-rose-700 px-4 py-2 text-white disabled:opacity-50">驳回</button>
          </div>}
          {row.status === "approved" && !readOnly && <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="min-w-[220px] flex-1 text-sm">取消原因
              <input value={notes[row.id] ?? ""} maxLength={500} disabled={busyId === row.id}
                onChange={event => setNotes(current => ({ ...current, [row.id]: event.target.value }))}
                className="mt-1 w-full rounded border p-2" />
            </label>
            <button type="button" disabled={Boolean(busyId)} onClick={() => void mutate(row, "cancel")}
              className="rounded border border-rose-300 px-4 py-2 text-rose-700 disabled:opacity-50">取消已通过申报</button>
          </div>}
        </article>;
      })}</div>}
    {receipt && <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4"
      role="dialog" aria-modal="true" aria-label="小票预览" onClick={() => setReceipt("")}>
      <button type="button" aria-label="关闭小票" onClick={() => setReceipt("")}
        className="absolute right-4 top-4 rounded bg-white px-3 py-2">关闭</button>
      <Image src={receipt} alt="无订单立替小票" width={1200} height={900} unoptimized
        className="max-h-[90vh] max-w-full object-contain"
        onClick={event => event.stopPropagation()} />
    </div>}
  </section>;
}
