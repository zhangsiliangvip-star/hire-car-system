"use client";

import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { createClient } from "@/lib/supabase/browser";
import { createDriverRequestId } from "@/lib/driver/orders";
import { orderReceiptDataSchema, orderReceiptLabels } from "@/lib/driver/order-receipts";
import { buildOrderReceiptPrintHtml } from "@/lib/order-receipt-print";
import { printA4Html } from "@/lib/print-a4";
import styles from "./order-receipts.module.css";

type ReceiptData = z.infer<typeof orderReceiptDataSchema>;
type Receipt = ReceiptData["receipts"][number];
const receiptKey = (receipt: Receipt) => JSON.stringify([receipt.bucket, receipt.path]);

export function ReceiptDialog({ receipt, close }: {
  receipt: Pick<Receipt, "url" | "detail"> & Partial<Pick<Receipt, "category">>;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  return <dialog ref={dialog} className={styles.dialog} aria-label="小票大图"
    onCancel={event => { event.stopPropagation(); close(); }} onClose={close}
    onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); } }}
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className={styles.viewer}>
      <header className={styles.toolbar}>
        <strong>{receipt.category ? `${orderReceiptLabels[receipt.category]} · ` : ""}{receipt.detail}</strong>
        <button type="button" onClick={close} autoFocus className={styles.close}>关闭</button>
      </header>
      {failed ? <p role="alert">图片加载失败，請关闭后重新点击票据重试。</p> :
        // Private short-lived signed URLs must not go through an image optimization cache.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={receipt.url} alt={`${receipt.category ? `${orderReceiptLabels[receipt.category]}：` : ""}${receipt.detail}`}
          className={styles.large} onError={() => setFailed(true)} />}
    </div>
  </dialog>;
}

export function OrderReceipts({ orderId, date, blocked = false, onChanged, onSwitching }: {
  orderId: string; date: string; blocked?: boolean; onChanged?: (signal: AbortSignal) => Promise<void>;
  onSwitching?: (busy: boolean) => void;
}) {
  const [data, setData] = useState<ReceiptData | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Receipt | null>(null);
  const [revision, setRevision] = useState(0);
  const [checked, setChecked] = useState<string[]>([]);
  const [printing, setPrinting] = useState(false);
  const [printError, setPrintError] = useState("");
  const printRequest = useRef<AbortController | null>(null);
  const switchRequest = useRef<AbortController | null>(null);
  const [switching, setSwitching] = useState(false);
  const [switchNotice, setSwitchNotice] = useState("");
  const [switchError, setSwitchError] = useState("");
  const [adding, setAdding] = useState<"company" | "trip" | null>(null);
  const [newDetail, setNewDetail] = useState("");
  const [newAmount, setNewAmount] = useState("");
  const [newFiles, setNewFiles] = useState<File[]>([]);
  const draftId = useRef<string | null>(null);
  const switchBusyCallback = useRef(onSwitching);
  useEffect(() => {
    let active = true;
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      try {
        const response = await fetch(`/api/order-receipts?orderId=${encodeURIComponent(orderId)}&date=${encodeURIComponent(date)}`,
          { cache: "no-store", signal: request.signal });
        const result: unknown = await response.json();
        if (!response.ok) throw new Error("无法读取已批准的小票，請刷新重试。");
        const parsed = orderReceiptDataSchema.parse(result);
        if (!active || request.signal.aborted || document.visibilityState !== "visible") return;
        setData(parsed); setError(""); setSelected(null); setChecked([]);
        if (parsed.enabled) timer = setTimeout(() => { clear(); void load(); }, 240000);
      } catch (cause) {
        if (!active || request.signal.aborted) return;
        console.error("Order receipts load failed.", cause);
        setError("无法读取已批准的小票，請点“小票刷新”重试。");
      }
    }
    function clear() {
      controller?.abort(); clearTimeout(timer); printRequest.current?.abort(); printRequest.current = null;
      if (switchRequest.current) { switchRequest.current.abort(); switchBusyCallback.current?.(false); }
      switchRequest.current = null; setSwitching(false); setSwitchNotice(""); setSwitchError("");
      setData(null); setSelected(null); setChecked([]); setError(""); setPrintError(""); setPrinting(false);
      setSwitchError(""); setSwitchNotice("");
    }
    function visibility() {
      clear();
      if (document.visibilityState === "visible") void load();
    }
    document.addEventListener("visibilitychange", visibility);
    const { data: subscription } = createClient().auth.onAuthStateChange(event => {
      if (event === "SIGNED_OUT") { active = false; clear(); }
    });
    if (document.visibilityState === "visible") void load();
    return () => {
      active = false; controller?.abort(); clearTimeout(timer);
      printRequest.current?.abort(); printRequest.current = null;
      if (switchRequest.current) { switchRequest.current.abort(); switchBusyCallback.current?.(false); }
      switchRequest.current = null;
      document.removeEventListener("visibilitychange", visibility);
      subscription.subscription.unsubscribe();
    };
  }, [orderId, date, revision]);
  useEffect(() => { switchBusyCallback.current = onSwitching; }, [onSwitching]);
  const printable = data?.receipts.filter(receipt =>
    receipt.category !== "fuel" && checked.includes(receiptKey(receipt))) ?? [];
  function toggle(receipts: Receipt[], include: boolean) {
    const keys = receipts.map(receiptKey);
    setChecked(current => include ? Array.from(new Set([...current, ...keys])) : current.filter(key => !keys.includes(key)));
  }
  async function printReceipts() {
    if (printRequest.current || printable.length === 0) return;
    const request = new AbortController();
    printRequest.current = request; setPrinting(true); setPrintError("");
    try {
      await printA4Html(buildOrderReceiptPrintHtml(printable, date), `${date} 立替小票`, {
        signal: request.signal,
        imageErrorMessage: "小票图片载入失败，請点击“小票刷新”后重新勾选打印。",
      });
    } catch (cause) {
      if (!request.signal.aborted) {
        console.error("Order receipt printing failed.", cause);
        setPrintError("立替小票打印失败，請点击“小票刷新”后重新勾选打印。");
      }
    } finally {
      if (printRequest.current === request) { printRequest.current = null; setPrinting(false); }
    }
  }
  async function reconcile(action: "add" | "switch" | "delete" | "edit",
    advance?: NonNullable<ReceiptData["advances"]>[number], expenseId?: string) {
        if (blocked || !onChanged || !data?.canManageAdvances || !data.state || switchRequest.current) return;
        const expense = advance?.expenses?.find(item => item.id === expenseId);
        if (action !== "add" && (!advance || !expense || advance.legacyUnverified)) return;
        let detail: string | null = null;
        let amount: number | null = null;
        const category: "company" | "trip" | null = action === "add" ? adding :
          action === "switch" && advance ? (advance.category === "company" ? "trip" : "company") : null;
        if (action === "add" || action === "edit") {
          const detailText = action === "add" ? newDetail : window.prompt("修改立替明细名称", expense!.detail);
          if (detailText === null) return;
          const amountText = action === "add" ? newAmount : window.prompt("修改金额（JPY，正整数）", String(expense!.amount));
          if (amountText === null) return;
          amount = Number(amountText);
          if (!detailText.trim() || detailText.trim().length > 200 || !/^\d+$/.test(amountText.trim()) ||
            !Number.isSafeInteger(amount) || amount < 1 || amount > 99999999999999) {
            setSwitchError("請填写有效的明细名称和正整数金额。"); return;
          }
          detail = detailText.trim();
        }
        if (action === "add" && (!category || newFiles.length > 5 || newFiles.some(file =>
          !["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 5242880))) {
          setSwitchError("請選択类别；票据最多5张，每张须为5MB以内的JPG、PNG或WebP照片。"); return;
        }
        const sourceCategory = advance?.category ?? category;
        if (!sourceCategory) return;
        const next = { ...data.state.totals };
        if (action === "add") next[sourceCategory] += amount!;
        else if (expense) next[sourceCategory] += action === "edit" ? amount! - expense.amount : -expense.amount;
        if (action === "switch" && category && expense) next[category] += expense.amount;
        const affected = action === "switch" && category ? [sourceCategory, category] : [sourceCategory];
        if (affected.some(key => !Number.isSafeInteger(next[key]) || next[key] < 0 || next[key] > 99999999999999)) {
          setSwitchError("明细合计超出允许范围，請刷新核对。"); return;
        }
        const summary = affected.map(key => `${orderReceiptLabels[key]}：当前账目 ¥${data.state!.booked[key].toLocaleString("ja-JP")} → 明细合计 ¥${next[key].toLocaleString("ja-JP")}`).join("\n");
        if (!window.confirm(`${summary}\n\n操作后将以全部已确认明细合计覆盖对应立替金额，可能覆盖人工输入的金额。确定继续？`)) return;
        const request = new AbortController();
        switchRequest.current = request; setSwitching(true); setSwitchNotice(""); setSwitchError("");
        switchBusyCallback.current?.(true);
        let saved = false;
        let sent = false;
        let uploaded: string[] = [];
        try {
          if (action === "add" && newFiles.length) {
            const supabase = createClient();
            const { data: auth, error: authError } = await supabase.auth.getUser();
            if (authError || !auth.user) throw new Error("登录已失效，請重新登录。");
            for (const file of newFiles) {
              const extension = file.type === "image/jpeg" ? "jpg" : file.type === "image/png" ? "png" : "webp";
              const path = `admin/${auth.user.id}/${orderId}/${createDriverRequestId()}.${extension}`;
              const { error: uploadError } = await supabase.storage.from("driver-finance-receipts")
                .upload(path, file, { contentType: file.type, upsert: false });
              if (uploadError) throw new Error("小票上传失败，請重试。");
              uploaded.push(path);
              if (request.signal.aborted) throw new Error("操作已取消。");
            }
          }
          sent = true;
          const response = await fetch("/api/order-receipts", {
            method: "POST", headers: { "Content-Type": "application/json" }, signal: request.signal,
            body: JSON.stringify({ orderId, date, action: "reconcile", operation: action,
              source: action === "add" || advance?.manual ? "manual" : "driver",
              claimId: advance?.claimId ?? null, expenseId: expenseId ?? draftId.current,
              expectedVersion: advance?.version ?? null, category, detail, amount, receipts: uploaded,
              expectedState: data.state }),
          });
          const result: unknown = await response.json();
          if (!response.ok) {
            if (response.status < 500) sent = false;
            throw new Error(typeof result === "object" && result !== null && "error" in result &&
              typeof result.error === "string" ? result.error : "立替操作未确认，請刷新核对。");
          }
          if (typeof result !== "object" || result === null || !("saved" in result) || result.saved !== true)
            throw new Error("立替操作结果无效，請刷新核对，勿重复操作。");
          saved = true;
          uploaded = [];
          if (action === "delete" && advance?.manual && expense?.receipts.length) {
            const { error: removeError } = await createClient().storage.from("driver-finance-receipts").remove(expense.receipts);
            if (removeError) {
              console.error("Deleted advance receipt cleanup failed.", removeError);
              setSwitchError("明细已削除，但小票文件清理失败，請联系管理员检查存储。");
            }
          }
          if (action === "add") { setAdding(null); setNewDetail(""); setNewAmount(""); setNewFiles([]); draftId.current = null; }
          if (request.signal.aborted) return;
          setData(null); setChecked([]); setSelected(null);
          await onChanged(request.signal);
          if (!request.signal.aborted) setSwitchNotice("立替明细已保存，相关账目已按确认的明细合计同步。");
        } catch (cause) {
          let cleanupFailed = false;
          if (!sent && uploaded.length) {
            const { error: removeError } = await createClient().storage.from("driver-finance-receipts").remove(uploaded);
            if (removeError) { cleanupFailed = true; console.error("Unattached advance receipt cleanup failed.", removeError); }
          }
          if (!request.signal.aborted) {
            console.error("Advance reconciliation failed.", cause);
            setSwitchError(saved ? "明细已保存，但订单汇总刷新失败。請刷新页面核对，勿重复操作。" :
              sent ? "操作结果未能确认，請刷新核对，勿重复操作；如上传了票据，请联系管理员检查存储。" :
              `${cause instanceof Error ? cause.message : "立替操作失败，請刷新核对。"}${cleanupFailed
                ? "已上传的临时票据清理失败，請联系管理员检查存储。" : ""}`);
          }
        } finally {
          if (switchRequest.current === request) {
            switchRequest.current = null; setSwitching(false);
            switchBusyCallback.current?.(false);
            if (saved) setRevision(value => value + 1);
          }
        }
  }
  if (data?.enabled === false) return null;
  return <section className={styles.receipts} aria-label="立替小票">
    <div className={styles.toolbar}><span>立替小票</span>
    </div>
    {printError && <p role="alert" className={styles.error}>{printError}</p>}
    {switchNotice && <p role="status">{switchNotice}</p>}
    {switchError && <p role="alert" className={styles.error}>{switchError}</p>}
    {onChanged && data?.state && <div className={styles.switches}>
      {data.advances?.some(advance => advance.legacyUnverified) &&
        <p className="text-xs text-amber-800">历史确认明细保留司机申報金额，明细合计可能与后台账目不同；以后台账目为准。</p>}
      <div className={styles.advanceColumns}>
        {(["company", "trip"] as const).map(category => {
          const advances = data.advances?.filter(advance => advance.category === category) ?? [];
          return <section key={category} className={styles.advanceColumn} aria-label={`${orderReceiptLabels[category]}明细列表`}>
            <h4 className={styles.advanceHeading}>
              <span>{orderReceiptLabels[category]}</span>
              <span className={styles.advanceAmount}>¥{advances.reduce((total, advance) =>
                total + advance.amount, 0).toLocaleString("ja-JP")}</span>
            </h4>
            {data.state!.booked[category] !== data.state!.totals[category] &&
              <p className="text-xs text-amber-800">{data.state!.manual?.[category]
                ? "管理员对金额进行了人工修改；" : "明细与账目金额不一致；"}账目为 ¥{data.state!.booked[category].toLocaleString("ja-JP")}。</p>}
            {advances.length === 0 ? <p className={styles.empty}>暂无明细</p> :
              advances.flatMap(advance => (advance.expenses ?? [undefined]).map(expense =>
                <div className={styles.advanceRow} key={`${advance.claimId}-${expense?.id ?? "all"}`}>
                  <span className={styles.advanceDetail}>{expense?.detail ?? advance.detail}</span>
                  <span className={styles.advanceAmount}>¥{(expense?.amount ?? advance.amount).toLocaleString("ja-JP")}</span>
                  {advance.legacyUnverified && <span className="col-span-full text-xs text-amber-800">历史确认，金额以后台账目为准；明细不可修改</span>}
                  {data.canManageAdvances && !advance.legacyUnverified && <div className={styles.rowActions}>
                  {expense && <button type="button" className={styles.smallAction}
                    disabled={blocked || switching || printing} aria-label={`修改${expense.detail}`}
                    onClick={() => { void reconcile("edit", advance, expense.id); }}>修改</button>}
                  <button type="button" className={styles.smallAction} disabled={blocked || switching || printing}
                    aria-label={`将${expense?.detail ?? advance.detail}切换为${orderReceiptLabels[category === "company" ? "trip" : "company"]}`}
                    title={blocked ? "請先保存訂単修改后再切换" : "仅此条明细的金额及全部票据一起转移"}
                    onClick={() => { void reconcile("switch", advance, expense?.id); }}>
                    {category === "company" ? "旅报" : "社报"}
                  </button>
                  {expense && <button type="button" className={`${styles.smallAction} ${styles.deleteAction}`}
                    disabled={blocked || switching || printing} aria-label={`削除${expense.detail}`}
                    onClick={() => { void reconcile("delete", advance, expense.id); }}>削除</button>}
                  </div>}
                </div>))}
            {data.canManageAdvances && <button type="button" className={styles.smallAction}
              disabled={blocked || switching || printing} onClick={() => {
                draftId.current = createDriverRequestId(); setAdding(category);
                setNewDetail(""); setNewAmount(""); setNewFiles([]); setSwitchError("");
              }}>新增明细</button>}
          </section>;
        })}
      </div>
      {adding && <div className={styles.manualForm}>
        <strong>新增{orderReceiptLabels[adding]}明细</strong>
        <label>名称<input value={newDetail} maxLength={200} disabled={switching}
          onChange={event => setNewDetail(event.target.value)} /></label>
        <label>金额（JPY）<input value={newAmount} inputMode="numeric" disabled={switching}
          onChange={event => setNewAmount(event.target.value)} /></label>
        <label>小票（可选，最多5张，每张不超过5MB）
          <input type="file" accept="image/jpeg,image/png,image/webp" multiple disabled={switching}
            onChange={event => setNewFiles(Array.from(event.target.files ?? []))} /></label>
        <div className={styles.rowActions}>
          <button type="button" className={styles.smallAction} disabled={blocked || switching}
            onClick={() => { void reconcile("add"); }}>确认并保存</button>
          <button type="button" className={styles.smallAction} disabled={switching}
            onClick={() => { setAdding(null); draftId.current = null; }}>取消</button>
        </div>
      </div>}
      {blocked && <p>請先保存訂単修改后再切换立替类别。</p>}
    </div>}
    <div className={styles.photoArea}>
    {error ? <p role="alert" className={styles.error}>{error}</p> :
      !data ? <p role="status">正在读取小票…</p> :
      data.receipts.length === 0 ? <p className={styles.empty}>本日暂无已批准的小票</p> :
      <div className={styles.groups}>
        {(["company", "trip", "fuel"] as const).map(category => {
          const receipts = data.receipts.filter(item => item.category === category);
          return receipts.length > 0 && <div key={category}>
            <h4>{category === "fuel" ? orderReceiptLabels[category] :
              <label className={styles.check}><input type="checkbox" disabled={printing}
                checked={receipts.every(receipt => checked.includes(receiptKey(receipt)))}
                aria-label={`全选${orderReceiptLabels[category]}小票`}
                onChange={event => toggle(receipts, event.target.checked)} />{orderReceiptLabels[category]}</label>}</h4>
            <div className={styles.thumbnails}>{receipts.map((receipt, index) =>
              <div key={`${receipt.path}-${index}`} className={styles.receipt}>
              <button type="button" className={styles.thumbnail}
                title={`${receipt.detail} · 点击放大`} aria-label={`${orderReceiptLabels[category]}小票 ${index + 1}：${receipt.detail}，点击放大`}
                onClick={() => setSelected(receipt)}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={receipt.url} alt={receipt.detail} loading="lazy"
                  onError={() => setError("部分小票图片加载失败，請点“小票刷新”重试。")} />
              </button>
              {category !== "fuel" && <label className={styles.check}>
                <input type="checkbox" disabled={printing} checked={checked.includes(receiptKey(receipt))}
                  aria-label={`打印${orderReceiptLabels[category]}小票 ${index + 1}：${receipt.detail}`}
                  onChange={event => toggle([receipt], event.target.checked)} />打印
              </label>}
              </div>)}</div>
          </div>;
        })}
      </div>}
    <div className={styles.actions}>
      <button type="button" disabled={switching} className={styles.refresh} onClick={() => {
        printRequest.current?.abort(); printRequest.current = null;
        setData(null); setSelected(null); setChecked([]); setError(""); setPrintError(""); setPrinting(false);
        setRevision(value => value + 1);
      }}>小票刷新</button>
      <button type="button" className={styles.print} disabled={switching || printing || !printable.length || !!error}
        onClick={() => { void printReceipts(); }}>{printing ? "正在组合小票…" : `立替小票批量打印${printable.length ? `（${printable.length}张）` : ""}`}</button>
    </div>
    </div>
    {selected && <ReceiptDialog receipt={selected} close={() => setSelected(null)} />}
  </section>;
}
