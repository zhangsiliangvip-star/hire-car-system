"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { z } from "zod";
import { createClient } from "@/lib/supabase/browser";
import { financeCategoryLabels, financeClaimSchema, type Expense } from "@/lib/driver/finance";
import { fuelClaimSchema } from "@/lib/driver/fuel";
import { orderReviewDataSchema, orderReviewKey, type OrderReviewRow } from "@/lib/driver/order-review";
import { orderReceiptDataSchema } from "@/lib/driver/order-receipts";
import { ReceiptDialog } from "@/components/order-receipts";
import styles from "./order-receipts.module.css";

type ReviewData = z.infer<typeof orderReviewDataSchema>;
type Receipt = z.infer<typeof orderReceiptDataSchema>["receipts"][number];
type ReviewContext = {
  data: ReviewData | null; blocked: boolean; busy: boolean;
  open: (orderId: string, name: string) => void;
};
const Context = createContext<ReviewContext | null>(null);
function label(row: OrderReviewRow) {
  return row.kind === "fuel" ? "燃油費" : financeCategoryLabels[row.claim.category];
}
function PendingPhotos({ row }: { row: OrderReviewRow }) {
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  const [selected, setSelected] = useState<Receipt | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const bucket = row.kind === "fuel" ? "driver-fuel-receipts" : "driver-finance-receipts";
        const items = row.kind === "fuel" ? row.claim.receipts.map(path => ({ path, detail: "燃油費" })) :
          row.claim.expenses.flatMap(item => item.receipts.map(path => ({ path, detail: item.detail })));
        const paths = [...new Set(items.map(item => item.path))];
        const signed = paths.length ? await createClient().storage.from(bucket).createSignedUrls(paths, 300) : null;
        if (signed?.error || (paths.length && !signed?.data)) throw new Error("Cannot read pending receipts.");
        const urls = new Map(signed?.data?.map(item => [item.path, item]));
        const photos: Receipt[] = items.map(item => {
          const value = urls.get(item.path);
          if (!value?.signedUrl || value.error) throw new Error("Pending receipt unavailable.");
          return { ...item, bucket, category: row.kind === "fuel" ? "fuel" : row.claim.category === "trip" ? "trip" : "company",
            url: value.signedUrl };
        });
        if (!active) return;
        setReceipts(photos);
        timer = setTimeout(() => { setReceipts(null); setSelected(null); void load(); }, 240000);
      } catch (cause) {
        if (!active) return;
        console.error("Pending receipt read failed.", cause instanceof Error ? cause.name : "UnknownError");
        setError("无法读取申報小票，請刷新小票后再核对。");
      }
    }
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [row, revision]);
  return <div className="mt-2">
    {error ? <p role="alert" className="text-sm text-red-700">{error}</p> :
      receipts === null ? <p role="status" className="text-xs text-gray-500">读取小票中…</p> :
      receipts.length === 0 ? <p className="text-xs text-gray-500">未上传小票</p> :
      <div className={styles.thumbnails}>{receipts.map((receipt, index) =>
        <button key={`${receipt.path}-${index}`} type="button" className={styles.thumbnail}
          aria-label={`${receipt.detail}小票 ${index + 1}，点击放大`} title={receipt.detail} onClick={() => setSelected(receipt)}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={receipt.url} alt={receipt.detail} loading="lazy"
            onError={() => setError("小票加载失败，請刷新小票后再核对。")} />
        </button>)}</div>}
    <button type="button" className="mt-1 text-xs text-blue-700" onClick={() => {
      setReceipts(null); setSelected(null); setError(""); setRevision(value => value + 1);
    }}>刷新小票</button>
    {selected && <ReceiptDialog receipt={selected} close={() => setSelected(null)} />}
  </div>;
}

function PendingExpenseEditor({ item, disabled, checked, select, save, move }: {
  item: Expense; disabled: boolean; checked: boolean; select: (checked: boolean) => void;
  save: (detail: string, amount: number) => Promise<void>; move: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [detail, setDetail] = useState(item.detail);
  const [amount, setAmount] = useState(String(item.amount));
  return <tr className="border-t border-slate-200 even:bg-slate-50">
    <td className="px-3 py-2 align-top">
      <input type="checkbox" aria-label={`选择${item.detail}`} checked={checked} disabled={disabled || editing}
        onChange={event => select(event.target.checked)} />
    </td>
    <td className="px-3 py-2 align-top break-words">
      {editing ? <input aria-label="明細" className="w-full min-w-32 rounded border bg-white p-1" maxLength={200}
        disabled={disabled} value={detail} onChange={event => setDetail(event.target.value)} /> : item.detail}
    </td>
    <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">
      {editing ? <input aria-label="金額" className="w-32 rounded border bg-white p-1" type="number" min="1" step="1"
        max="99999999999999" disabled={disabled} value={amount} onChange={event => setAmount(event.target.value)} /> :
        `${item.amount.toLocaleString("ja-JP")} JPY`}
    </td>
    <td className="whitespace-nowrap px-3 py-2 text-right align-top">
      {editing ? <>
        <button type="button" disabled={disabled} className="text-blue-700"
          onClick={() => void save(detail, Number(amount))}>保存修改</button>
        <button type="button" disabled={disabled} className="ml-3" onClick={() => {
          setDetail(item.detail); setAmount(String(item.amount)); setEditing(false);
        }}>取消</button>
      </> : <>
        <button type="button" className="text-blue-700" disabled={disabled} onClick={() => {
          select(false); setEditing(true);
        }}>修改</button>
        <button type="button" className="ml-3 text-blue-700" disabled={disabled}
          onClick={() => void move()}>转为{item.type === "company" ? "旅报" : "社报"}</button>
      </>}
    </td>
  </tr>;
}

function ReviewDialog({ rows, name, busy, blocked, error, notice, close, review, edit, move }: {
  rows: OrderReviewRow[]; name: string; busy: boolean; blocked: boolean; close: () => void;
  error: string; notice: string;
  review: (row: OrderReviewRow, decision: "approved" | "rejected", note: string, expenseIds?: string[]) => Promise<void>;
  edit: (row: OrderReviewRow, item: Expense, detail: string, amount: number) => Promise<void>;
  move: (row: OrderReviewRow, item: Expense) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [selections, setSelections] = useState<Record<string, string[]>>({});
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  function dismiss() {
    if (busy) return;
    if (rows.some(row => notes[orderReviewKey(row)]?.trim()) && !window.confirm("关闭会放弃尚未提交的审核备注，是否继续？")) return;
    close();
  }
  return <dialog ref={dialog} className={styles.dialog} aria-label="訂単财务审核"
    onCancel={event => { event.preventDefault(); dismiss(); }}
    onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); dismiss(); } }}
    onClick={event => { if (event.target === event.currentTarget) dismiss(); }}>
    <div className="p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="min-w-0 break-words font-semibold">{name} · 運転士申報审核</h2>
        <button type="button" disabled={busy} onClick={dismiss} className="rounded border px-3 py-1">关闭</button>
      </div>
      <p className="mb-3 text-xs text-gray-600">仅审核待审核申報。批准才入账；驳回相当于从訂単待审核区削除，不计入金額，但保留記録并允许運転士重報。已批准申報不能在此撤销。</p>
      {error && <p role="alert" className="mb-3 text-sm text-red-700">{error}</p>}
      {notice && <p role="status" className="mb-3 text-sm text-emerald-800">{notice}</p>}
      {blocked && <p role="alert" className="mb-3 text-sm text-red-700">訂単有未完成保存或保存错误，請先处理后再审核。</p>}
      {!rows.length && <p className="py-4 text-sm text-gray-500">本訂単本月没有待审核申報。</p>}
      <div className="space-y-3">{rows.map(row => {
        const key = orderReviewKey(row);
        const selectionKey = `${key}-${row.claim.version}`;
        const selected = selections[selectionKey] ?? [];
        const advance = row.kind === "finance" && row.claim.category !== "overtime";
        const emptyAdvance = advance && row.claim.expenses.length === 0;
        const selectedAmount = row.kind === "finance" ?
          row.claim.expenses.filter(item => selected.includes(item.id)).reduce((sum, item) => sum + item.amount, 0) : 0;
        const amount = row.kind === "fuel" ? row.claim.amount :
          row.claim.category === "overtime" ? null : row.claim.expenses.reduce((total, item) => total + item.amount, 0);
        return <section key={key} className={`rounded border p-3 ${row.kind === "finance" && row.claim.category === "trip" ? "border-amber-300 bg-amber-50" : "border-slate-300 bg-white"}`}
          aria-label={`${row.date} ${label(row)}待审核`}>
          <div className="flex flex-wrap justify-between gap-2 text-sm font-semibold">
            <h3 className="min-w-0 break-words">{row.date} · {row.driverName} · {label(row)}
              {row.kind === "finance" && (row.claim.displayHistorical ?? row.claim.historical) ? " · 歴史訂単" : ""}</h3>
            <span>{amount === null && row.kind === "finance" ? `${row.claim.overtimeHours} 小時` : `${amount?.toLocaleString("ja-JP")} JPY`}</span>
          </div>
          {emptyAdvance && <p role="status" className="mt-3 text-sm text-amber-800">
            空申报，无可审核明细。关闭后移出待审核，不计入金额；历史记录保留，不影响其他申报和已入账数据。
          </p>}
          {advance && row.kind === "finance" && !emptyAdvance && <>
            <div className="mt-2 overflow-x-auto rounded border border-slate-200 bg-white">
              <table className="w-full min-w-[36rem] table-fixed text-sm">
                <thead className="bg-slate-100 text-left text-xs text-slate-600"><tr>
                  <th className="w-12 px-3 py-2">选择</th><th className="px-3 py-2">项目</th>
                  <th className="w-40 px-3 py-2 text-right">金额</th><th className="w-44 px-3 py-2 text-right">操作</th>
                </tr></thead>
                <tbody>{row.claim.expenses.map(item =>
                  <PendingExpenseEditor key={`${item.id}-${row.claim.version}`} item={item} disabled={busy || blocked}
                    checked={selected.includes(item.id)} select={checked => setSelections(current => ({
                      ...current, [selectionKey]: checked ? [...(current[selectionKey] ?? []), item.id] :
                        (current[selectionKey] ?? []).filter(id => id !== item.id),
                    }))} save={(detail, amount) => edit(row, item, detail, amount)} move={() => move(row, item)} />)}</tbody>
              </table>
            </div>
            <p className="mt-2 text-xs text-slate-600">已选 {selected.length} 项 · {selectedAmount.toLocaleString("ja-JP")} JPY；未选明细继续待审核。</p>
          </>}
          {row.kind === "finance" && row.claim.category === "overtime" &&
            <p className="mt-1 text-xs text-gray-600">批准后替换该日超時小時数，按后台单价重算金額。</p>}
          {row.kind === "fuel" && <p className="mt-1 text-xs text-gray-600">批准后追加到该訂単当天燃油費，不计運転士立替或应発工資。</p>}
          {!emptyAdvance && (row.kind === "fuel" || row.claim.category !== "overtime") && <PendingPhotos key={`${key}-${row.claim.version}`} row={row} />}
          {!emptyAdvance && <label className="mt-3 block text-xs">审核备注（驳回必填）
            <input aria-label={`${row.date} ${label(row)}审核备注`} maxLength={500} disabled={busy || blocked}
              className="mt-1 w-full rounded border p-2 text-sm" value={notes[key] ?? ""}
              onChange={event => setNotes(current => ({ ...current, [key]: event.target.value }))} />
          </label>}
          <div className="mt-2 flex gap-2">
            {!emptyAdvance && <button type="button" disabled={busy || blocked || (advance && !selected.length)} className="rounded bg-emerald-700 px-3 py-2 text-sm text-white disabled:opacity-50"
              onClick={() => void review(row, "approved", notes[key] ?? "", advance ? selected : undefined)}>
              {advance ? "批准所选入账" : "批准入账"}</button>}
            <button type="button" disabled={busy || blocked} className="rounded border border-red-300 px-3 py-2 text-sm text-red-700 disabled:opacity-50"
              onClick={() => void review(row, "rejected", notes[key] ?? "")}>{emptyAdvance ? "关闭空申报" : advance ? "驳回整份申報" : "驳回移除"}</button>
          </div>
        </section>;
      })}</div>
    </div>
  </dialog>;
}

export function OrderFinanceReviewProvider({ month, enabled, blocked, onApproved, children }: {
  month: string; enabled: boolean; blocked: boolean; onApproved: (signal: AbortSignal) => Promise<void>; children: ReactNode;
}) {
  const [data, setData] = useState<ReviewData | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<{ orderId: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);
  const lock = useRef(false);
  const writeController = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let controller: AbortController | null = null;
    function invalidate() { ++generation.current; }
    async function load() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      try {
        const response = await fetch(`/api/order-finance-review?month=${encodeURIComponent(month)}`,
          { cache: "no-store", signal: request.signal });
        const result = await response.json();
        if (!active || request.signal.aborted) return;
        if (!response.ok) throw new Error(result.error || "无法读取訂単待审核申報。");
        setData(orderReviewDataSchema.parse(result));
      } catch (cause) {
        if (!active || request.signal.aborted) return;
        console.error("Order finance review load failed.", cause instanceof Error ? cause.name : "UnknownError");
        setError("无法读取待审核申報，請点“刷新待审核”重试。");
      }
    }
    function clear() {
      invalidate(); controller?.abort(); writeController.current?.abort(); lock.current = false;
      setData(null); setSelected(null); setError(""); setNotice(""); setBusy(false);
    }
    function visibility() { clear(); if (document.visibilityState === "visible") void load(); }
    const { data: subscription } = createClient().auth.onAuthStateChange(event => {
      if (event === "SIGNED_OUT") { active = false; clear(); }
    });
    document.addEventListener("visibilitychange", visibility);
    if (document.visibilityState === "visible") void load();
    return () => {
      active = false; invalidate(); controller?.abort(); writeController.current?.abort(); lock.current = false;
      subscription.subscription.unsubscribe(); document.removeEventListener("visibilitychange", visibility);
    };
  }, [month, enabled, revision]);
  async function review(row: OrderReviewRow, decision: "approved" | "rejected", note: string, expenseIds?: string[]) {
    if (lock.current || blocked) return;
    const closeEmpty = row.kind === "finance" && row.claim.category !== "overtime" &&
      row.claim.expenses.length === 0 && decision === "rejected";
    if (closeEmpty) note = "后台关闭空申报，未入账，历史记录保留";
    if (decision === "rejected" && !note.trim()) { setError("驳回時請填写原因，便于運転士重新申報。"); return; }
    if (expenseIds && (row.kind !== "finance" || decision !== "approved" || !expenseIds.length ||
      expenseIds.some(id => !row.claim.expenses.some(item => item.id === id)))) {
      setError("所选明细已变化，請刷新后重试。"); return;
    }
    if (!window.confirm(closeEmpty ? "确认关闭这笔空申报？仅移出待审核，不计入金额，历史记录保留，不影响其他申报和已入账数据。" : decision === "approved" ?
      `确认${row.date}的${label(row)}${expenseIds ? `所选 ${expenseIds.length} 项` : ""}入账？請核对是否已手工录入相同数据。` :
      "确认驳回整份申報的全部待审核明细（与勾选无关）？不计入金額，保留审核記録，運転士可重新申報。")) return;
    const current = generation.current;
    const controller = new AbortController();
    writeController.current = controller;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    let resultUncertain = true;
    try {
      const body = row.kind === "fuel" ? { fuelId: row.claim.id, expectedVersion: row.claim.version, decision, note } :
        { assignmentId: row.claim.assignmentId, claimId: row.claim.claimId,
          category: row.claim.category, expectedVersion: row.claim.version, decision, note, expenseIds,
          ...(closeEmpty ? { closeEmpty: true } : {}) };
      const response = await fetch("/api/driver-finance-review", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: controller.signal,
      });
      resultUncertain = response.ok || response.status >= 500;
      const result = await response.json();
      if (current !== generation.current) return;
      if (!response.ok) throw new Error(result.error || "审核未获确认，請刷新核对后再操作。");
      const saved = row.kind === "fuel" ? fuelClaimSchema.parse(result.fuelClaim) : financeClaimSchema.parse(result.claim);
      if (saved.status !== decision || saved.version !== row.claim.version + 1 ||
        saved.assignmentId !== row.claim.assignmentId ||
        (row.kind === "fuel" ? !("id" in saved) || saved.id !== row.claim.id :
          !("category" in saved) || saved.category !== row.claim.category ||
          ("claimId" in saved && saved.claimId !== row.claim.claimId))) throw new Error("审核返回结果不匹配，請刷新核对。");
      let pending: OrderReviewRow | null = null;
      if (expenseIds && row.kind === "finance") {
        const remaining = row.claim.expenses.filter(item => !expenseIds.includes(item.id));
        if (!("expenses" in saved) || JSON.stringify(saved.expenses) !==
          JSON.stringify(row.claim.expenses.filter(item => expenseIds.includes(item.id))))
          throw new Error("批准明细不匹配。");
        if (remaining.length) {
          const claim = financeClaimSchema.parse(result.pendingClaim);
          if (claim.status !== "pending" || claim.assignmentId !== row.claim.assignmentId ||
            claim.category !== row.claim.category || claim.version !== row.claim.version + 1 ||
            !claim.claimId || claim.claimId === row.claim.claimId || JSON.stringify(claim.expenses) !== JSON.stringify(remaining))
            throw new Error("剩余明细不匹配。");
          pending = { ...row, claim: { ...claim, status: "pending" } };
        } else if (result.pendingClaim !== null) throw new Error("剩余明细不匹配。");
      }
      setData(previous => previous ? { ...previous, rows: previous.rows.flatMap(item =>
        orderReviewKey(item) === orderReviewKey(row) ? (pending ? [pending] : []) : [item]) } : previous);
      setNotice(closeEmpty ? "已关闭空申报，未入账；历史记录保留。" :
        decision === "approved" ? "已批准入账。" : "已驳回并移出待审核区，未计入金額；記録保留，運転士可重新申報。");
      if (decision === "approved") {
        try { await onApproved(controller.signal); }
        catch (cause) {
          if (current !== generation.current) return;
          console.error("Approved order totals refresh failed.", cause instanceof Error ? cause.name : "UnknownError");
          setError("已批准入账，但列表金額刷新失败，請刷新页面核对，勿重复批准。");
        }
      }
    } catch (cause) {
      if (current !== generation.current) return;
      console.error("Order finance review failed.", cause instanceof Error ? cause.name : "UnknownError");
      if (resultUncertain) setData(null);
      setError(resultUncertain ? "审核结果未获确认，請刷新核对入账及待审核明细，勿重复批准。" :
        cause instanceof Error ? cause.message : "审核未获确认，請刷新核对。");
    } finally {
      if (current === generation.current) { lock.current = false; setBusy(false); }
    }
  }
  async function edit(row: OrderReviewRow, item: Expense, detail: string, amount: number) {
    if (lock.current || blocked || row.kind !== "finance") return;
    if (!row.claim.claimId || !detail.trim() || detail.trim().length > 200 ||
      !Number.isSafeInteger(amount) || amount < 1 || amount > 99999999999999) {
      setError("請检查明細及正整数金額，或刷新后重试。"); return;
    }
    const current = generation.current;
    const controller = new AbortController();
    writeController.current = controller;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch("/api/order-receipts", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ orderId: row.orderId, date: row.date, claimId: row.claim.claimId,
          expectedVersion: row.claim.version, expenseId: item.id, action: "edit", detail: detail.trim(), amount }),
      });
      const result = await response.json();
      if (current !== generation.current) return;
      if (!response.ok) throw new Error(result.error || "修改未完成，請刷新核对。");
      const saved = financeClaimSchema.parse(result.claim);
      if (result.updated !== true || saved.claimId !== row.claim.claimId || saved.status !== "pending" ||
        saved.version !== row.claim.version + 1 || saved.category !== row.claim.category)
        throw new Error("修改结果不匹配，請刷新核对。");
      setData(previous => previous ? { ...previous, rows: previous.rows.map(value =>
        orderReviewKey(value) === orderReviewKey(row) && value.kind === "finance" ?
          { ...value, claim: { ...saved, status: "pending" } } : value) } : previous);
      setNotice("已修改待审核明细，尚未入账。");
    } catch (cause) {
      if (current !== generation.current) return;
      console.error("Pending advance edit failed.", cause instanceof Error ? cause.name : "UnknownError");
      setError(cause instanceof Error ? cause.message : "修改未完成，請刷新核对。");
    } finally {
      if (current === generation.current) { lock.current = false; setBusy(false); }
    }
  }
  async function move(row: OrderReviewRow, item: Expense) {
    if (lock.current || blocked || row.kind !== "finance" || row.claim.category === "overtime") return;
    if (!row.claim.claimId) { setError("无法识别申報，請刷新后重试。"); return; }
    if (!window.confirm(`将「${item.detail}」转为${item.type === "company" ? "旅報" : "社報"}待审核？`)) return;
    const current = generation.current;
    const controller = new AbortController();
    writeController.current = controller;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    let saved = false;
    try {
      const response = await fetch("/api/order-receipts", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ orderId: row.orderId, date: row.date, claimId: row.claim.claimId,
          expectedVersion: row.claim.version, expenseId: item.id, action: "pending-switch",
          category: row.claim.category === "company" ? "trip" : "company" }),
      });
      const result = await response.json();
      if (current !== generation.current) return;
      if (!response.ok || result.switched !== true) throw new Error(result.error || "切换未完成，請刷新核对。");
      saved = true;
      const refreshed = await fetch(`/api/order-finance-review?month=${encodeURIComponent(month)}`,
        { cache: "no-store", signal: controller.signal });
      const data = await refreshed.json();
      if (current !== generation.current) return;
      if (!refreshed.ok) throw new Error("待审核列表刷新失败。");
      setData(orderReviewDataSchema.parse(data));
      setNotice("已切换待审核明细，尚未入账。");
    } catch (cause) {
      if (current !== generation.current) return;
      console.error("Pending advance switch failed.", cause instanceof Error ? cause.name : "UnknownError");
      if (saved) setData(null);
      setError(saved ? "已切换，但待审核列表刷新失败，請刷新核对，勿重复操作。" :
        cause instanceof Error ? cause.message : "切换未完成，請刷新核对。");
    } finally {
      if (current === generation.current) { lock.current = false; setBusy(false); }
    }
  }
  return <Context.Provider value={{ data: enabled ? data : { enabled: false, rows: [] }, blocked, busy,
    open: (orderId, name) => { if (!lock.current) { setSelected({ orderId, name }); setError(""); setNotice(""); } } }}>
    {enabled && data?.enabled !== false && <div className="mb-3 text-sm">
      <button type="button" disabled={busy} className="text-blue-700 disabled:opacity-50" onClick={() => {
        setData(null); setSelected(null); setError(""); setNotice(""); setRevision(value => value + 1);
      }}>刷新待审核</button>
      {!data && !error && <span className="ml-3 text-gray-500" role="status">读取待审核申報中…</span>}
      {error && <p role="alert" className="mt-1 text-red-700">{error}</p>}
      {notice && <p role="status" className="mt-1 text-emerald-800">{notice}</p>}
    </div>}
    {children}
    {selected && data?.enabled && <ReviewDialog rows={data.rows.filter(row => row.orderId === selected.orderId)}
      name={selected.name} busy={busy} blocked={blocked} error={error} notice={notice}
      close={() => setSelected(null)} review={review} edit={edit} move={move} />}
  </Context.Provider>;
}

export function OrderFinanceReviewButton({ orderId, name }: { orderId: string; name: string }) {
  const context = useContext(Context);
  if (!context?.data?.enabled) return null;
  const count = context.data.rows.filter(row => row.orderId === orderId).length;
  if (!count) return null;
  return <button type="button" disabled={context.busy || context.blocked} aria-haspopup="dialog"
    className="mt-1 block text-left text-xs font-semibold text-amber-700 hover:underline disabled:cursor-default"
    onClick={() => context.open(orderId, name)}>運転士申報待审核 {count} 项</button>;
}

export function OrderFinanceReviewList({ orders, onOpenOrder }: {
  orders: { id: string; customer: string }[]; onOpenOrder: (orderId: string, date: string) => void;
}) {
  const context = useContext(Context);
  if (!context?.data?.enabled) return null;
  const rows = context.data.rows;
  const pendingIds = new Set(rows.map(row => row.orderId));
  const pendingOrders = orders.filter(order => pendingIds.has(order.id));
  if (!pendingOrders.length) return <p className="rounded border bg-white p-4 text-sm text-gray-500">本月当前地域没有待审核申報。</p>;
  return <section className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-5 py-4"
    aria-label="運転士申報待审核">
    <h3 className="text-sm font-semibold text-amber-900">運転士申報待审核</h3>
    <p className="mt-1 text-xs text-amber-800">按申報服务月份显示当前地域的訂単，不受下方财务筛选条件影响。</p>
    <div className="mt-2 flex flex-wrap gap-x-6 gap-y-2">
      {pendingOrders.map(order => <div key={order.id}>
        <span className="text-sm font-medium text-gray-900">{order.customer || "未填写"}</span>
        <div className="text-xs text-gray-600">{[...new Map(rows
          .filter(row => row.orderId === order.id).map(row => [`${row.date}-${row.driverName}`, row])).values()]
          .map(row => <p key={`${row.date}-${row.driverName}`}>
            <button type="button" className="text-blue-700 hover:underline"
              onClick={() => onOpenOrder(order.id, row.date)}>{row.date} · {row.driverName} · 查看訂単财务</button>
          </p>)}</div>
        <OrderFinanceReviewButton orderId={order.id} name={order.customer || "未填写"} />
      </div>)}
    </div>
  </section>;
}
