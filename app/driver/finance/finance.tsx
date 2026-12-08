"use client";

import DriverNavigation from "@/app/driver/navigation";
import Link from "next/link";
import { ReceiptDialog } from "@/components/order-receipts";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { createClient } from "@/lib/supabase/browser";
import { createDriverRequestId, japanDate } from "@/lib/driver/orders";
import { expenseTotals, financeClaimSchema, financeDataSchema, financeSubmissionSchema,
  financeCategoryLabels, type Expense, type FinanceData, type FinanceCategory } from "@/lib/driver/finance";
import "./finance.css";
import { fuelClaimSchema, fuelSubmissionSchema, type FuelClaim } from "@/lib/driver/fuel";

const yen = (value: number) => `¥${value.toLocaleString("ja-JP")}`;
const labels = { pending: "待后台确认", approved: "已确认入账", rejected: "已退回，請修改后提交" };
function tripLabel(item: FinanceData["trips"][number]) {
  return item.orderName?.trim() || "未命名订单";
}
function editableExpenses(item: FinanceData["trips"][number] | undefined) {
  return item?.claims.filter(claim => claim.category !== "overtime" && claim.status !== "approved")
    .flatMap(claim => claim.expenses) ?? [];
}
function canEditFuel(claim: FuelClaim) {
  if (claim.status !== "approved" || claim.legacyUnverified || !claim.firstSubmittedAt) return false;
  const submitted = new Date(claim.firstSubmittedAt);
  return !Number.isNaN(submitted.getTime()) && japanDate(0, submitted) === japanDate();
}
export default function DriverFinance({ initialDate, initialAssignmentId, initialView }: {
  initialDate?: string; initialAssignmentId?: string; initialView?: "wages";
} = {}) {
  const [month, setMonth] = useState(() => (initialDate ?? japanDate()).slice(0, 7));
  const [date, setDate] = useState(() => initialDate ?? japanDate());
  const [data, setData] = useState<FinanceData | null>(null);
  const [selected, setSelected] = useState("");
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [hours, setHours] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const [receipt, setReceipt] = useState("");
  const [view, setView] = useState<"claims" | "wages">(initialView ?? "claims");
  const [fuelAmount, setFuelAmount] = useState("");
  const [fuelReceipts, setFuelReceipts] = useState<string[]>([]);
  const [fuelEditing, setFuelEditing] = useState("");
  const [fuelFormOpen, setFuelFormOpen] = useState(false);
  const today = japanDate();
  const futureDate = date > today;
  const lock = useRef(false);
  const generation = useRef(0);
  const pickingReceipt = useRef(false);
  const selectedDate = useRef(date);
  const pending = useRef<{ key: string; id: string } | null>(null);
  const initialTarget = useRef(initialAssignmentId);
  const trip = data?.trips.find(item => item.assignmentId === selected);
  const displayHistorical = trip?.historical && (!trip.orderStartDate || trip.orderStartDate < "2026-12-01");
  const fuelEligible = date >= "2026-12-01" && (!trip?.historical ||
    (trip.orderStartDate !== undefined && trip.orderStartDate >= "2026-12-01"));
  const overtimeClaim = trip?.claims.find(item => item.category === "overtime");
  const fuelClaim = data?.fuelClaims.find(item => item.id === fuelEditing);
  const advanceSections = (["company", "trip"] as const).map(category => {
    const claim = trip?.claims.find(item => item.category === category && item.status !== "approved");
    const confirmed = trip?.claims.filter(item => item.category === category && item.status === "approved") ?? [];
    return { category, claim, confirmed };
  });
  const orderDirty = (["company", "trip"] as const).some(type =>
    JSON.stringify(expenses.filter(item => item.type === type)) !==
    JSON.stringify(trip?.claims.find(item => item.category === type && item.status !== "approved")?.expenses || [])) ||
    Number(hours || 0) !== (overtimeClaim?.overtimeHours ?? trip?.existingOvertimeHours ?? 0);
  const fuelDirty =
    Number(fuelAmount || 0) !== (fuelClaim?.amount || 0) ||
    JSON.stringify(fuelReceipts) !== JSON.stringify(fuelClaim?.receipts || []);
  const dirty = orderDirty || fuelDirty;

  useEffect(() => {
    const controller = new AbortController();
    const current = ++generation.current;
    async function load() {
      try {
        const response = await fetch(`/api/driver/finance?month=${encodeURIComponent(month)}`,
          { cache: "no-store", signal: controller.signal });
        if (response.status === 401) { location.replace("/driver/login?next=%2Fdriver%2Ffinance"); return; }
        const result = await response.json();
        if (controller.signal.aborted || generation.current !== current) return;
        if (!response.ok) throw new Error(result.error || "无法读取财务。");
        const parsed = financeDataSchema.parse(result);
        setData(parsed);
        setFuelAmount(""); setFuelReceipts([]); setFuelEditing(""); setFuelFormOpen(false);
        if (initialTarget.current) {
          const item = parsed.trips.find(trip => trip.assignmentId === initialTarget.current && trip.date === selectedDate.current);
          if (item) {
            setSelected(item.assignmentId);
            setExpenses(editableExpenses(item));
            setHours(String(item.claims.find(claim => claim.category === "overtime")?.overtimeHours ?? item.existingOvertimeHours));
          } else setError("所选财务記録不存在或当前不可修改，請返回日歴核对。");
          initialTarget.current = undefined;
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        console.error("Driver finance load failed.", cause);
        setError(cause instanceof Error ? cause.message : "无法读取财务。");
      } finally { if (!controller.signal.aborted) setLoading(false); }
    }
    void load();
    function hide() {
      // Native phone photo pickers temporarily hide the page before delivering the file.
      if (pickingReceipt.current) { setReceipt(""); return; }
      if (document.visibilityState === "hidden") {
        ++generation.current; controller.abort(); lock.current = false; pending.current = null;
        setBusy(false); setLoading(true); setData(null); setSelected(""); setExpenses([]); setHours("");
        setReceipt(""); setNotice(""); setError("");
        setFuelAmount(""); setFuelReceipts([]); setFuelEditing(""); setFuelFormOpen(false);
      }
      else setRevision(value => value + 1);
    }
    const { data: subscription } = createClient("driver").auth.onAuthStateChange(event => {
      if (event === "SIGNED_OUT") {
        pickingReceipt.current = false;
        ++generation.current; controller.abort(); setData(null); setSelected(""); setExpenses([]); setHours("");
        setReceipt(""); setNotice(""); setError(""); pending.current = null; location.replace("/driver/login");
        setFuelAmount(""); setFuelReceipts([]); setFuelEditing(""); setFuelFormOpen(false);
      }
    });
    function cancelPicker() { pickingReceipt.current = false; }
    document.addEventListener("visibilitychange", hide);
    document.addEventListener("cancel", cancelPicker, true);
    return () => {
      generation.current = current + 1; controller.abort(); subscription.subscription.unsubscribe();
      document.removeEventListener("visibilitychange", hide); document.removeEventListener("cancel", cancelPicker, true);
    };
  }, [month, revision]);

  function canLeave() { return !dirty || window.confirm("切换会放弃尚未提交的明細，是否继续？"); }
  function changeDate(next: string) {
    if (!next || next === date || !canLeave()) return;
    initialTarget.current = undefined;
    const nextMonth = next.slice(0, 7);
    if (nextMonth !== month) {
      setLoading(true); setData(null); setMonth(nextMonth);
    }
    selectedDate.current = next;
    setDate(next); setSelected(""); setExpenses([]); setHours(""); setReceipt(""); setNotice(""); setError("");
    setFuelAmount(""); setFuelReceipts([]); setFuelEditing(""); setFuelFormOpen(false);
    pending.current = null;
  }
  function choose(id: string) {
    if (id === selected || !canLeave()) return;
    const item = data?.trips.find(item => item.assignmentId === id);
    setSelected(id); setExpenses(editableExpenses(item));
    setHours(item ? String(item.claims.find(claim => claim.category === "overtime")?.overtimeHours ?? item.existingOvertimeHours) : "");
    setFuelAmount(""); setFuelReceipts([]); setFuelEditing(""); setFuelFormOpen(false);
    setNotice(""); setError(""); setReceipt(""); pending.current = null;
  }
  function openFuel(claim?: FuelClaim) {
    if (fuelFormOpen && fuelDirty && !window.confirm("切换会放弃尚未提交的燃油費，是否继续？")) return;
    setFuelEditing(claim?.id ?? ""); setFuelAmount(claim ? String(claim.amount) : "");
    setFuelReceipts(claim?.receipts ?? []); setFuelFormOpen(true); setNotice(""); setError(""); pending.current = null;
  }
  function edit(id: string, patch: Partial<Expense>) {
    setExpenses(items => items.map(item => item.id === id ? { ...item, ...patch } : item));
  }
  async function upload(id: string, files: FileList | null) {
    const isFuel = id === "fuel";
    if (!files?.length || lock.current || (!isFuel && !trip)) return;
    const selectedFiles = Array.from(files);
    const expense = expenses.find(item => item.id === id);
    if (!isFuel && (!expense || !trip)) { setError("請先選択訂単和費用明細。"); return; }
    const receiptCount = isFuel ? fuelReceipts.length : expense?.receipts.length || 0;
    if (receiptCount + selectedFiles.length > 5) { setError("每条明細最多5张票据。"); return; }
    const pathPrefix = isFuel ? date : trip && expense ? `${trip.assignmentId}/${expense.type}` : "";
    if (!pathPrefix) { setError("无法确定票据所属訂単。"); return; }
    if (selectedFiles.some(file => !["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 5242880)) {
      setError("票据請使用5MB以内的JPG、PNG或WebP照片。"); return;
    }
    lock.current = true; setBusy(true); setError("");
    const current = generation.current;
    try {
      const supabase = createClient("driver");
      const { data: auth, error: authError } = await supabase.auth.getUser();
      if (current !== generation.current) return;
      if (authError || !auth.user) throw new Error("登录已失效，請重新登录。");
      for (const file of selectedFiles) {
        const extension = file.type === "image/jpeg" ? "jpg" : file.type === "image/png" ? "png" : "webp";
        const path = `${auth.user.id}/${pathPrefix}/${createDriverRequestId()}.${extension}`;
        const { error: uploadError } = await supabase.storage.from(isFuel ? "driver-fuel-receipts" : "driver-finance-receipts")
          .upload(path, file, { contentType: file.type, upsert: false });
        if (current !== generation.current) return;
        if (uploadError) throw new Error(`票据上传失败：${uploadError.message}；已上传的票据仍保留，請核对后重试。`);
        if (isFuel) setFuelReceipts(items => [...items, path]);
        else setExpenses(items => items.map(item => item.id === id ? { ...item, receipts: [...item.receipts, path] } : item));
      }
    } catch (cause) {
      if (current !== generation.current) return;
      console.error("Driver receipt upload failed.", cause); setError(cause instanceof Error ? cause.message : "票据上传失败。");
    } finally { if (current === generation.current) { lock.current = false; setBusy(false); } }
  }
  async function viewReceipt(path: string, bucket = "driver-finance-receipts") {
    const current = generation.current;
    try {
      const { data: signed, error: signingError } = await createClient("driver").storage.from(bucket).createSignedUrl(path, 60);
      if (current !== generation.current) return;
      if (signingError || !signed) throw new Error("票据读取失败，請重试。");
      setReceipt(signed.signedUrl);
    } catch (cause) { if (current === generation.current) { console.error("Receipt read failed.", cause); setError(cause instanceof Error ? cause.message : "票据读取失败。"); } }
  }
  function handleAdvanceReceipt(event: MouseEvent<HTMLButtonElement>) {
    void viewReceipt(event.currentTarget.value);
  }
  function handleAdvanceSubmit(event: MouseEvent<HTMLButtonElement>) {
    const category = event.currentTarget.value;
    if (category === "company" || category === "trip") void submit(category);
  }
  async function refreshWages(current: number) {
    try {
      const response = await fetch(`/api/driver/finance?month=${encodeURIComponent(month)}`, { cache: "no-store" });
      const result = await response.json();
      if (current !== generation.current) return;
      if (!response.ok) throw new Error(result.error || "月工資读取失败。");
      const saved = financeDataSchema.parse(result);
      setData(value => value ? { ...value, wages: saved.wages, manualItems: saved.manualItems } : null);
    } catch (cause) {
      if (current !== generation.current) return;
      console.error("Driver wages refresh after finance save failed.", cause);
      throw new Error("费用已保存，但月工資汇总刷新失败；請稍后重新打开财务页核对，不要重复录入同笔费用。");
    }
  }
  async function submitFuel() {
    if (lock.current || !trip || !fuelEligible || !fuelFormOpen) return;
    if (date > japanDate()) { setError("未到用車日期，暂不能申報燃油費。"); return; }
    if (fuelEditing && (!fuelClaim || !canEditFuel(fuelClaim))) { setError("燃油費修改期限已过，請联系管理员。"); return; }
    if (!fuelAmount.trim()) { setError("請填写燃油費金額。"); return; }
    const content = { date, assignmentId: trip.assignmentId, fuelId: fuelClaim?.id ?? null,
      amount: Number(fuelAmount), receipts: fuelReceipts,
      expectedVersion: fuelClaim?.version || 0 };
    const key = JSON.stringify(content);
    if (pending.current?.key !== key) pending.current = { key, id: createDriverRequestId() };
    const parsed = fuelSubmissionSchema.safeParse({ ...content, requestId: pending.current.id });
    if (!parsed.success) { setError("請選択当天关联訂単、检查燃油費并上传至少一张油票；已提交的燃油費可改为0。"); return; }
    const current = generation.current;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    let savedConfirmed = false;
    try {
      const response = await fetch("/api/driver/fuel", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(parsed.data) });
      const result = await response.json();
      if (current !== generation.current) return;
      if (response.status === 409) {
        setError(result.error || "燃油費申報已变化；本次未入账，請刷新并联系管理员。");
        return;
      }
      if (!response.ok) throw new Error(result.error || "燃油費申報未确认。");
      const saved = fuelClaimSchema.parse(result.claim);
      savedConfirmed = true;
      setData(value => value ? { ...value, fuelClaims: [...value.fuelClaims.filter(item => item.id !== saved.id), saved] } : null);
      setFuelAmount(""); setFuelReceipts([]); setFuelEditing(""); setFuelFormOpen(false);
      pending.current = null; setNotice(saved.status === "approved"
        ? "燃油費已保存并更新关联訂単当天燃油費，不加入運転士立替和应発金額。"
        : "燃油費已提交，待后台确认；請勿重复手工录入。");
      if (saved.status === "approved") await refreshWages(current);
    } catch (cause) {
      if (current !== generation.current) return;
      console.error("Driver fuel submission failed.", cause);
      const message = cause instanceof Error ? cause.message : "燃油費提交失败。";
      setError(savedConfirmed ? message :
        `${message}；提交结果未确认，请先核对已提交明細，避免重新录入；也可直接重试当前表单。`);
    } finally { if (current === generation.current) { lock.current = false; setBusy(false); } }
  }
  async function submit(targetCategory: FinanceCategory) {
    if (lock.current || !trip) return;
    if (trip.date > japanDate() && targetCategory === "overtime") {
      setError("未到用車日期，暂不能申報超時。"); return;
    }
    const content = { assignmentId: trip.assignmentId, historical: trip.historical, category: targetCategory,
      expectedVersion: trip.claims.find(item => item.category === targetCategory &&
        (targetCategory === "overtime" || item.status !== "approved"))?.version || 0,
      expenses: targetCategory === "overtime" ? [] : expenses.filter(item => item.type === targetCategory),
      overtimeHours: targetCategory === "overtime" ? Number(hours || 0) : 0 };
    const key = JSON.stringify(content);
    if (pending.current?.key !== key) pending.current = { key, id: createDriverRequestId() };
    const parsed = financeSubmissionSchema.safeParse({ ...content, requestId: pending.current.id });
    if (!parsed.success) { setError("請填写每条費用明細及正整数金額；超時为0–999小時，最多两位小数。"); return; }
    lock.current = true; setBusy(true); setError(""); setNotice("");
    const current = generation.current;
    try {
      const response = await fetch("/api/driver/finance", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(parsed.data),
      });
      const result = await response.json();
      if (current !== generation.current) return;
      if (!response.ok) throw new Error(result.error || "提交未获确认，請重新打开财务页核对。");
      const claim = financeClaimSchema.parse(result.claim);
      setData(current => current ? { ...current, trips: current.trips.map(item =>
        item.assignmentId === claim.assignmentId ? { ...item, claims: [
          ...item.claims.filter(value => claim.claimId ? value.claimId !== claim.claimId : value.category !== claim.category), claim,
        ] } : item) } : null);
      pending.current = null; setNotice(claim.status === "approved"
        ? `${financeCategoryLabels[claim.category]}已保存并更新訂単当天财务；其他分类可继续填写。`
        : claim.category !== "overtime" && trip.date > japanDate()
          ? `${financeCategoryLabels[claim.category]}已预先填写，待行程完成后由后台确认；暂未计入訂単财务。`
        : `${financeCategoryLabels[claim.category]}已提交，待后台确认；其他分类可继续填写。`);
      if (claim.status === "approved") await refreshWages(current);
    } catch (cause) {
      if (current !== generation.current) return;
      console.error("Driver finance submit failed.", cause); setError(cause instanceof Error ? cause.message : "提交失败。");
    } finally { if (current === generation.current) { lock.current = false; setBusy(false); } }
  }
  const dayTrips = data?.trips.filter(item => item.date === date) || [];
  const selectedFuelClaims = data?.fuelClaims.filter(item => item.date === date && item.assignmentId === selected) ?? [];
  const dayTotals = expenseTotals(dayTrips.flatMap(item => item.assignmentId === selected ?
    [...expenses, ...item.claims.filter(claim => claim.status === "approved").flatMap(claim => claim.expenses)] :
    item.claims.flatMap(claim => claim.expenses)));
  const wages = data?.wages.reduce((total, row) => ({
    base: total.base + row.base, bonus: total.bonus + row.bonus,
    overtime: total.overtime + row.overtime, advances: total.advances + row.advances,
  }), { base: 0, bonus: 0, overtime: 0, advances: 0 });
  return <main className="driver-main driver-finance">
    <DriverNavigation active="finance" busy={busy} canLeave={canLeave} />
    {initialDate && <Link className="driver-link" href={`/driver/history?month=${encodeURIComponent(month)}`}
      onClick={event => { if (busy || !canLeave()) event.preventDefault(); }}>‹ 返回日歴</Link>}
    <h1>财务工資</h1>
    <section className="driver-card driver-finance-guides" aria-labelledby="driver-finance-guides-title">
      <h2 id="driver-finance-guides-title">司导操作指引</h2>
      <div className="driver-finance-guide-links">
        <a className="driver-link" href="/driver/guides/advance-expense-guide.pdf"
          target="_blank" rel="noopener noreferrer">立替申報操作指引（PDF）</a>
        <a className="driver-link" href="/driver/guides/fuel-expense-guide.pdf"
          target="_blank" rel="noopener noreferrer">燃油費申報操作指引（PDF）</a>
      </div>
    </section>
    <div className="driver-tabs" aria-label="财务界面">
      <button type="button" aria-pressed={view === "claims"} onClick={() => { setView("claims"); setReceipt(""); }}>立替申報</button>
      <button type="button" aria-pressed={view === "wages"} onClick={() => { setView("wages"); setReceipt(""); }}>月工資</button>
    </div>
    {error && <p className="driver-error" role="alert">{error}</p>}
    {notice && <p className="driver-notice" role="status">{notice}</p>}
    {loading ? <p className="driver-empty">正在读取财务…</p> : data && <>
      {view === "wages" ? <section className="driver-card"><h2>本月工資</h2>
        <div className="driver-row"><span>基本工資</span><strong>{yen(wages!.base)}</strong></div>
        <div className="driver-row"><span>奖励工資</span><strong>{yen(wages!.bonus)}</strong></div>
        <div className="driver-row"><span>超時工資</span><strong>{yen(wages!.overtime)}</strong></div>
        {data.manualItems.map((item, index) => <div className="driver-row" key={`manual-${index}`}><span>{item.name}</span><strong>{yen(item.amount)}</strong></div>)}
        <div className="driver-row"><span>后台已记運転士立替</span><strong>{yen(wages!.advances)}</strong></div>
        <details><summary>按日工資及立替明細</summary>{data.wages.map((row, index) =>
          <div className="driver-row" key={`${row.date}-${index}`}><span>{row.date}</span><strong>{yen(row.base + row.bonus + row.overtime + row.advances)}</strong></div>)}</details>
        <div className="driver-row"><span>应発金額</span><strong>{yen(wages!.base + wages!.bonus + wages!.overtime + wages!.advances +
          data.manualItems.reduce((sum, item) => sum + item.amount, 0))}</strong></div>
      </section> : <>
      <div className="finance-date-row"><label className="driver-field">用車日期<input type="date" value={date} disabled={busy}
        onChange={event => changeDate(event.target.value)} /></label>
        <button className="driver-link" type="button" disabled={busy} onClick={() => changeDate(japanDate())}>当日</button></div>
      <label className="driver-field">選択当天訂単<select value={selected} disabled={busy} onChange={event => choose(event.target.value)}>
        <option value="">請選択当天訂単</option>{dayTrips.map(item =>
          <option key={item.assignmentId} value={item.assignmentId}>{tripLabel(item)}</option>)}
      </select></label>
      {!dayTrips.length && <p className="driver-empty">当天暂无本人可申報的行程。</p>}
      {trip && advanceSections.map(({ category, claim, confirmed }) =>
        <section className="driver-card" key={category} aria-label={financeCategoryLabels[category]}>
        <h2>{financeCategoryLabels[category]}{displayHistorical ? " · 历史訂単" : ""}</h2>
        <p className="driver-muted">{category === "company" ? "此费用无需向发单方请求" : "此费用需要向发单方额外请求"}</p>
        {claim && <p className="driver-muted">{labels[claim.status]} {claim.reviewNote}</p>}
        {confirmed.map(approved => <div className="finance-status finance-status-approved" key={approved.claimId ?? `${approved.category}-${approved.submittedAt}`}>
          <p className="driver-muted">{approved.legacyUnverified ? "历史申報已确认，金额以后台账目为准，司机不可修改。" :
            "已确认入账，司机不可修改。"} {approved.reviewNote}</p>
          {approved.expenses.map(item => <div key={item.id}>
            <div className="driver-row"><span>{item.detail}</span><strong>{yen(item.amount)}</strong></div>
            {item.receipts.map((path, index) => <button key={`${path}-${index}`} className="driver-link" type="button"
              value={path} onClick={handleAdvanceReceipt}>查看票据 {index + 1}　</button>)}
          </div>)}
        </div>)}
        {claim && <p className="driver-muted">确认前可修改后重新提交；尚未计入訂単财务。</p>}
        <fieldset disabled={busy} className="finance-fields">
          <button className="driver-link" type="button" onClick={() => setExpenses(items => [...items,
            { id: createDriverRequestId(), type: category, detail: "", amount: 0, receipts: [] }])}
            disabled={expenses.filter(item => item.type === category).length >= 50 || busy}>＋添加{financeCategoryLabels[category]}明細</button>
          {expenses.filter(item => item.type === category).map((item, index) => {
            const submitted = claim?.expenses.find(value => value.id === item.id);
            return <div className={`finance-expense${submitted ? ` finance-status finance-status-${claim?.status}` : ""}`} key={item.id}>
            <h3>{index + 1}. {item.type === "company" ? "社報" : "旅報"}</h3>
            <p className="driver-muted">{submitted ? labels[claim!.status] : "未提交"}
              {submitted && JSON.stringify(submitted) !== JSON.stringify(item) ? "（有未提交的修改）" : ""}</p>
            <div className="finance-expense-row">
            <label className="driver-field">明細<input maxLength={200} value={item.detail} onChange={event => edit(item.id, { detail: event.target.value })} /></label>
            <label className="driver-field">金額（JPY）<input type="number" min="1" max="99999999999999" step="1" inputMode="numeric"
              onWheel={event => event.currentTarget.blur()}
              value={item.amount || ""} onChange={event => edit(item.id, { amount: Number(event.target.value) })} /></label>
            </div>
            <label className="driver-field">上传票据（可选，最多5张）<span className="finance-file-picker">
              <span aria-hidden="true">ファイルを選択</span><input type="file" accept="image/jpeg,image/png,image/webp" multiple
              onClick={() => { pickingReceipt.current = true; }}
              onChange={event => { pickingReceipt.current = false; void upload(item.id, event.target.files); event.target.value = ""; }} /></span></label>
            <p className="driver-muted">已上传 {item.receipts.length} 张</p>
            {item.receipts.map((path, receiptIndex) => <button className="driver-link" type="button" key={path}
              onClick={() => { edit(item.id, { receipts: item.receipts.filter(value => value !== path) }); setReceipt(""); }}>
              移除票据 {receiptIndex + 1}　
            </button>)}
            <button className="driver-link" type="button" onClick={() => setExpenses(items => items.filter(value => value.id !== item.id))}>削除此明細</button>
          </div>})}
        </fieldset>
        {expenses.filter(item => item.type === category).flatMap(item => item.receipts).map((path, index) =>
          <button key={`${path}-${index}`} className="driver-link" value={path} onClick={handleAdvanceReceipt}>查看票据 {index + 1}　</button>)}
        <button className="driver-button" disabled={busy} value={category} onClick={handleAdvanceSubmit}>{busy ? "正在处理…" : `保存${financeCategoryLabels[category]}并提交`}</button>
      </section>)}
      {trip && <section className="driver-card">
        <h2>超時申報{displayHistorical ? " · 历史訂単" : ""}</h2>
        {overtimeClaim && <p className="driver-muted">{labels[overtimeClaim.status]} {overtimeClaim.reviewNote}</p>}
          <label className="driver-field">超時小時数<input type="number" min="0" max="999" step="0.01" inputMode="decimal"
            disabled={busy || futureDate}
            onWheel={event => event.currentTarget.blur()}
            placeholder="例：1.5" value={hours} onChange={event => setHours(event.target.value)} /></label>
        <button className="driver-button" disabled={busy || futureDate} onClick={() => void submit("overtime")}>保存超時并提交</button>
      </section>}
      {trip && <section className="driver-card"><h2>当日燃油費</h2>
        {futureDate && <p className="driver-muted">未到用車日期，暂不能申報燃油費。</p>}
        {trip.historical && !fuelEligible && <p className="driver-muted">历史行程的燃油費需联系管理员处理。</p>}
        {!trip.historical && !fuelEligible && <p className="driver-muted">2026年12月1日前用車的燃油費請联系管理员处理。</p>}
        {selectedFuelClaims.map((claim, index) => <div className={`finance-status finance-status-${claim.status}`} key={claim.id}>
          <div className="driver-row"><span>燃油費 {index + 1}</span><strong>{yen(claim.amount)}</strong></div>
          <p className="driver-muted">{claim.legacyUnverified ? "历史申報已确认，金额以后台账目为准，不可修改。" :
            claim.status === "rejected" ? "已退回" : labels[claim.status]} {claim.reviewNote}</p>
          {claim.receipts.map((path, receiptIndex) => <button className="driver-link" type="button" key={path}
            onClick={() => void viewReceipt(path, "driver-fuel-receipts")}>查看油票 {receiptIndex + 1}　</button>)}
          {canEditFuel(claim) && fuelEligible && <button className="driver-link" type="button" disabled={busy}
            onClick={() => openFuel(claim)}>修改此笔燃油費（日本时间提交当日内）</button>}
          {claim.status === "approved" && !claim.legacyUnverified && !canEditFuel(claim) &&
            <p className="driver-muted">修改期限已过或首次提交时间无法确认，請联系管理员。</p>}
        </div>)}
        {!selectedFuelClaims.length && <p className="driver-muted">此訂単尚无燃油費申報。</p>}
        <p className="driver-muted">提交结果不明确时，请先刷新核对已有申報，避免重复录入。</p>
        {fuelEligible && <button className="driver-link" type="button" disabled={busy || futureDate}
          onClick={() => openFuel()}>＋添加燃油費</button>}
        {fuelFormOpen && fuelEligible && <><fieldset className="finance-fields" disabled={busy || futureDate}>
          <p className="driver-muted">{fuelClaim ? "修改已提交燃油費" : "未提交的新燃油費"}；关联当前選択的訂単。</p>
          <label className="driver-field">燃油費（JPY）<input type="number" min={fuelClaim ? "0" : "1"} max="99999999999999" step="1" inputMode="numeric"
            value={fuelAmount} onChange={event => setFuelAmount(event.target.value)} onWheel={event => event.currentTarget.blur()} /></label>
          <label className="driver-field">油票上传（至少1张，最多5张）<span className="finance-file-picker">
            <span aria-hidden="true">ファイルを選択</span><input type="file" accept="image/jpeg,image/png,image/webp" multiple
            onClick={() => { pickingReceipt.current = true; }}
            onChange={event => { pickingReceipt.current = false; void upload("fuel", event.target.files); event.target.value = ""; }} /></span></label>
          <p className="driver-muted">已上传 {fuelReceipts.length} 张</p>
          {fuelReceipts.map((path, index) => <button className="driver-link" type="button" key={path}
            onClick={() => { setFuelReceipts(items => items.filter(item => item !== path)); setReceipt(""); }}>移除油票 {index + 1}　</button>)}
        </fieldset>
        {fuelReceipts.map((path, index) => <button className="driver-link" type="button" key={path}
          onClick={() => void viewReceipt(path, "driver-fuel-receipts")}>查看油票 {index + 1}　</button>)}
        <button className="driver-button" disabled={busy || futureDate}
          onClick={() => void submitFuel()}>保存燃油費并提交</button></>}
      </section>}
      <section className="driver-card"><h2>運転士立替汇総</h2>
        <div className="driver-row"><span>社報立替</span><strong>{yen(dayTotals.company)}</strong></div>
        <div className="driver-row"><span>旅報立替</span><strong>{yen(dayTotals.trip)}</strong></div>
        <div className="driver-row"><span>運転士立替合计</span><strong>{yen(dayTotals.company + dayTotals.trip)}</strong></div>
        <p className="driver-muted">所选日期全部訂単，包含待审、已确认、退回及当前草稿，不代表已報销金額。</p>
      </section>
      </>}
    </>}
    {receipt && <ReceiptDialog receipt={{ url: receipt, detail: "運転士财务票据" }} close={() => setReceipt("")} />}
  </main>;
}
