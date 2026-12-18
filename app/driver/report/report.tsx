"use client";

import DriverNavigation from "@/app/driver/navigation";
import Link from "next/link";
import { DriverReportDutyRows } from "@/components/driver-report-duty-rows";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { createClient } from "@/lib/supabase/browser";
import { createDriverRequestId } from "@/lib/driver/orders";
import { captureReportFields, clearReportDrafts, migrateLegacyReportDraftForVehicles, readReportDraft, readReportDrafts,
  reportVehicleCloudDraftSchema, sameVehicleCloudDraft, writeReportDraft, type ReportVehicleCloudDraft, type ReportDraft } from "@/lib/driver/report-draft";
import { defaultDutyEndDate, departureFromForm, durationLabel, formatManualClock, fromJapanInput, isBlankReportStop, reportCommandSchema, reportDataSchema, reportDefaultsSchema, reportHistorySchema, reportTime,
  reportHeaderSchema, reportHeaderShapeSchema, reportOnDate, reportSchema, reportVehicleOptionsSchema,
  reportVehicleSubmitSchema, reportTimeOrderError, reportTotals, returnFromForm, stopFromForm, toJapanInput, type DailyReport } from "@/lib/driver/reports";
import { z } from "zod";
import styles from "./report.module.css";

type Action = z.infer<typeof reportCommandSchema>["action"];
type Save = (action: Action, payload: unknown) => Promise<boolean>;

function validDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

function draftBase(restored: ReportDraft | null, cloud: ReportVehicleCloudDraft | undefined): ReportVehicleCloudDraft | null | undefined {
  if (!restored) return cloud ?? null;
  if (restored.cloudBase !== undefined) {
    if (restored.cloudBase === null) return cloud ? undefined : null;
    const parsed = reportVehicleCloudDraftSchema.safeParse(restored.cloudBase);
    if (!parsed.success || !cloud || !sameVehicleCloudDraft(parsed.data, cloud)) return undefined;
    return cloud;
  }
  if (!cloud) return null;
  const keys = Object.keys(restored.fields);
  const same = restored.reportId === cloud.reportId && restored.version === cloud.version &&
    restored.serviceDate === cloud.serviceDate && restored.assignment === cloud.assignment &&
    keys.length === Object.keys(cloud.fields).length && keys.every(key => restored.fields[key] === cloud.fields[key]) &&
    JSON.stringify(restored.stopIds ?? []) === JSON.stringify(cloud.stopIds);
  return same ? cloud : undefined;
}

function localFromCloud(cloud: ReportVehicleCloudDraft): ReportDraft {
  return {
    draftId: cloud.draftId, reportId: cloud.reportId, version: cloud.version, serviceDate: cloud.serviceDate,
    assignment: cloud.assignment, fields: cloud.fields, stopIds: cloud.stopIds,
    starting: cloud.reportId === null, cloudBase: cloud,
  };
}

async function reportsForDate(serviceDate: string, recent: DailyReport[], signal?: AbortSignal): Promise<DailyReport[]> {
  const monthResponse = await fetch(`/api/driver/report-history?month=${encodeURIComponent(serviceDate.slice(0, 7))}`,
    { cache: "no-store", signal });
  if (monthResponse.status === 401) { location.replace("/driver/login"); throw new Error("請重新登录。"); }
  if (!monthResponse.ok) throw new Error("无法读取该日期的日報，請重试。");
  const summaries = z.object({ reports: reportHistorySchema }).strict().parse(await monthResponse.json()).reports;
  const reports: DailyReport[] = [];
  for (const summary of summaries.filter(item => item.serviceDate === serviceDate)) {
    const existing = recent.find(item => item.id === summary.id);
    if (existing) { reports.push(existing); continue; }
    const response = await fetch(`/api/driver/report-history?reportId=${encodeURIComponent(summary.id)}`,
      { cache: "no-store", signal });
    if (response.status === 401) { location.replace("/driver/login"); throw new Error("請重新登录。"); }
    if (!response.ok) throw new Error("无法读取该日期的日報，請刷新重试。");
    const report = z.object({ report: reportSchema }).strict().parse(await response.json()).report;
    if (report.id !== summary.id || report.serviceDate !== serviceDate) throw new Error("所选日期与日報不一致。");
    reports.push(report);
  }
  return reports;
}

function formatManualTimeInput(input: HTMLInputElement) {
  input.value = formatManualClock(input.value);
}

function formatManualTimes(root: ParentNode) {
  if (typeof root.querySelectorAll !== "function") return;
  root.querySelectorAll<HTMLInputElement>("[data-manual-time]").forEach(formatManualTimeInput);
}

function LocationRows({ locationKey, disabled, fields }: {
  locationKey: string; disabled: boolean;
  fields?: Record<string, string>;
}) {
  const label = "開始地点";
  const formId = "report-checkout";
  return <tbody aria-label={label}>
    <tr className="driver-sheet-location"><th scope="row" className="driver-location-label"><span>開始<br />地点</span></th><td>
      <form id={formId} onSubmit={event => event.preventDefault()}>
        <input key={locationKey} name="address" aria-label={`${label}地址`}
          disabled={disabled} maxLength={300} autoComplete="off" defaultValue={fields?.[`${formId}/address`] ?? "車庫"} />
      </form>
    </td><td><input form={formId} name="km" aria-label={`${label}公里数`} placeholder="km" type="number" inputMode="decimal" disabled={disabled}
        min="0" max="9999999" step="0.1" defaultValue={fields?.[`${formId}/km`] ?? ""} /></td>
      <td className="driver-time-cell">—</td>
      <td><input form={formId} name="departedAt" aria-label="開始地点出発時間" type="text" inputMode="numeric"
        data-manual-time pattern="(?:[01][0-9]|2[0-3]):[0-5][0-9]" maxLength={5} placeholder="0900"
        onBlur={e => formatManualTimeInput(e.currentTarget)} disabled={disabled} defaultValue={fields?.[`${formId}/departedAt`] ?? ""} /></td></tr>
  </tbody>;
}
function NewReturnRow({ disabled, fields }: { disabled: boolean; fields?: Record<string, string> }) {
  const formId = "report-edit-return";
  return <tbody aria-label="归库記録"><tr className="driver-sheet-location">
    <th scope="row" className="driver-location-label"><span>終了<br />地点</span></th><td><form id={formId} data-return onSubmit={event => event.preventDefault()}>
      <input name="address" aria-label="終了地点地址" maxLength={300} disabled={disabled}
        defaultValue={fields?.[`${formId}/address`] ?? "車庫"} />
    </form></td><td><input form={formId} name="km" aria-label="归库公里表" type="number"
      inputMode="decimal" min="0" max="9999999" step="0.1" disabled={disabled}
      defaultValue={fields?.[`${formId}/km`] ?? ""} /></td>
    <td><input form={formId} name="returnedAt" aria-label="归库時間" type="text" inputMode="numeric"
      data-manual-time pattern="(?:[01][0-9]|2[0-3]):[0-5][0-9]" maxLength={5} placeholder="0900"
      onBlur={e => formatManualTimeInput(e.currentTarget)} disabled={disabled}
      defaultValue={fields?.[`${formId}/returnedAt`] ?? ""} /></td><td className="driver-time-cell">—</td>
  </tr></tbody>;
}
function DraftStopRow({ stopId, index, disabled, fields, remove }: {
  stopId: string; index: number; disabled: boolean; fields?: Record<string, string>;
  remove: (stopId: string) => Promise<void>;
}) {
  const formId = `report-stop-${stopId}`;
  return <tbody aria-label={`经由地 ${index + 1}`}><tr className="driver-sheet-location">
    <th scope="row">经由{index + 1}</th><td><div className="driver-stop-address">
      <form id={formId} data-stop-id={stopId}>
        <input name="address" aria-label={`经由地 ${index + 1} 地址`} maxLength={300} disabled={disabled}
          defaultValue={fields?.[`${formId}/address`] ?? ""} />
      </form>
      <button type="button" className="driver-stop-delete" aria-label={`削除经由地 ${index + 1}`}
        disabled={disabled} onClick={() => void remove(stopId)}>×</button>
    </div></td>
    <td><input form={formId} name="km" aria-label={`经由地 ${index + 1} 公里数`} type="number" inputMode="decimal"
      min="0" max="9999999" step="0.1" placeholder="km" disabled={disabled}
      defaultValue={fields?.[`${formId}/km`] ?? ""} /></td>
    {(["arrivedAt", "departedAt"] as const).map(name => <td key={name}>
      <input form={formId} name={name} aria-label={`经由地 ${index + 1} ${name === "arrivedAt" ? "到着" : "出発"}時間`}
        type="text" inputMode="numeric" data-manual-time pattern="(?:[01][0-9]|2[0-3]):[0-5][0-9]" maxLength={5}
        placeholder="0900" onBlur={e => formatManualTimeInput(e.currentTarget)} disabled={disabled}
        defaultValue={fields?.[`${formId}/${name}`] ?? ""} />
    </td>)}
  </tr></tbody>;
}
function ReturnRow({ report, depotAddress, disabled, saveChanges, fields }: {
  report: DailyReport; disabled: boolean; saveChanges: () => Promise<void>;
  depotAddress: string;
  fields?: Record<string, string>;
}) {
  const formId = "report-edit-return";
  return <tbody aria-label="归库記録"><tr className="driver-sheet-location">
    <th scope="row" className="driver-location-label"><span>終了<br />地点</span></th><td><form id={formId} data-return onSubmit={e => { e.preventDefault(); void saveChanges(); }}>
      <input key={report.returnAddress} name="address" aria-label="終了地点地址" maxLength={300}
        disabled={disabled} defaultValue={fields?.[`${formId}/address`] ?? (report.returnAddress || depotAddress)} />
    </form></td><td><input key={report.returnKm} form={formId} name="km" aria-label="归库公里表" type="number"
      inputMode="decimal" min="0" max="9999999" step="0.1" disabled={disabled} defaultValue={fields?.[`${formId}/km`] ?? report.returnKm ?? ""} /></td>
    <td><input key={report.returnedAt} form={formId} name="returnedAt" aria-label="归库時間" type="text" inputMode="numeric"
      data-manual-time pattern="(?:[01][0-9]|2[0-3]):[0-5][0-9]" maxLength={5} placeholder="0900"
      onBlur={e => formatManualTimeInput(e.currentTarget)} disabled={disabled}
      defaultValue={fields?.[`${formId}/returnedAt`] ?? toJapanInput(report.returnedAt).slice(11, 16)} /></td><td className="driver-time-cell">—</td>
  </tr></tbody>;
}
function DepartureRow({ report, depotAddress, disabled, saveChanges, fields }: {
  report: DailyReport; disabled: boolean; saveChanges: () => Promise<void>;
  depotAddress: string;
  fields?: Record<string, string>;
}) {
  const formId = "report-edit-departure";
  return <tbody aria-label="出库記録"><tr className="driver-sheet-location">
    <th scope="row" className="driver-location-label"><span>開始<br />地点</span></th><td><form id={formId} data-departure onSubmit={e => { e.preventDefault(); void saveChanges(); }}>
      <input key={report.departureAddress} name="address" aria-label="開始地点地址" required maxLength={300}
        disabled={disabled} defaultValue={fields?.[`${formId}/address`] ?? (report.departureAddress || depotAddress)} />
    </form></td><td><input key={report.departureKm} form={formId} name="km" aria-label="出库公里表" type="number"
      inputMode="decimal" min="0" max="9999999" step="0.1" required disabled={disabled} defaultValue={fields?.[`${formId}/km`] ?? report.departureKm} /></td>
    <td className="driver-time-cell">—</td><td><input key={report.departedAt} form={formId} name="departedAt"
      aria-label="出库時間" type="text" inputMode="numeric" data-manual-time pattern="(?:[01][0-9]|2[0-3]):[0-5][0-9]"
      maxLength={5} placeholder="0900" onBlur={e => formatManualTimeInput(e.currentTarget)}
      disabled={disabled} defaultValue={fields?.[`${formId}/departedAt`] ?? toJapanInput(report.departedAt).slice(11, 16)} /></td>
  </tr></tbody>;
}
function AddStopForm({ disabled, save }: {
  disabled: boolean; save: Save;
}) {
  return <tbody aria-label="添加经由地"><tr><td colSpan={5}><div className="driver-stop-add">
    <button type="button" className="driver-button" aria-label="追加空白经由地" disabled={disabled} onClick={async () => {
      await save("add_stop", { address: "", arrivedAt: null, departedAt: null });
    }}>＋</button>
  </div></td></tr></tbody>;
}
function StopRow({ stop, index, disabled, saveChanges, removeStop, allowDelete, fields }: {
  stop: DailyReport["stops"][number]; index: number; disabled: boolean;
  saveChanges: () => Promise<void>; removeStop: (stopId: string) => Promise<void>; allowDelete: boolean;
  fields?: Record<string, string>;
}) {
  const formId = `report-stop-${stop.id}`;
  const recordedKm = stop.departedKm ?? stop.arrivedKm ?? stop.plannedKm ?? null;
  async function correct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await saveChanges();
  }
  return <tbody aria-label={`经由地 ${index + 1}`}>
      <tr className="driver-sheet-location"><th scope="row">经由{index + 1}</th><td>
        <div className="driver-stop-address">
          <form id={formId} data-stop-id={stop.id} onSubmit={correct}>
            <input key={stop.address} name="address" aria-label={`经由地 ${index + 1} 地址`} disabled={disabled} maxLength={300} defaultValue={fields?.[`${formId}/address`] ?? stop.address} />
          </form>
          {allowDelete && <button type="button" className="driver-stop-delete" aria-label={`削除经由地 ${index + 1}`}
            title="削除该经由地及其已填写内容" disabled={disabled}
            onClick={() => {
              if (window.confirm(`确定削除经由地 ${index + 1}？该行已填写内容也会削除。`)) void removeStop(stop.id);
            }}>×</button>}
        </div>
      </td><td className="driver-stop-km">
          <input key={recordedKm} form={formId} name="km" disabled={disabled} type="number" inputMode="decimal" min="0" max="9999999" step="0.1"
            aria-label={`经由地 ${index + 1} 公里数（公里表累计读数）`}
            placeholder="km" defaultValue={fields?.[`${formId}/km`] ?? recordedKm ?? ""} />
      </td>
        {(["arrived", "departed"] as const).map(prefix => {
          const label = prefix === "arrived" ? "到着" : "出発";
          const time = toJapanInput(stop[`${prefix}At`]).slice(11, 16);
          return <td key={prefix}>
            <input key={stop[`${prefix}At`]} form={formId} name={`${prefix}At`} disabled={disabled} type="text" inputMode="numeric"
              data-manual-time pattern="(?:[01][0-9]|2[0-3]):[0-5][0-9]" maxLength={5} placeholder="0900"
              onBlur={e => formatManualTimeInput(e.currentTarget)} aria-label={`经由地 ${index + 1} ${label}時間`}
              defaultValue={fields?.[`${formId}/${prefix}At`] ?? time} />
          </td>;
        })}
      </tr>
    </tbody>;
}

export default function DriverReport({ initialReportId, initialDate, returnMonth }: {
  initialReportId?: string; initialDate?: string; returnMonth?: string;
} = {}) {
  const [data, setData] = useState<z.infer<typeof reportDataSchema> | null>(null);
  const [selected, setSelected] = useState<string | null>(initialReportId ?? null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(true);
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [starting, setStarting] = useState(false);
  const [dirty, setDirtyState] = useState(false);
  const [newDate, setNewDate] = useState(() => initialDate ?? reportTime(new Date().toISOString()).slice(0, 10));
  const [defaults, setDefaults] = useState<z.infer<typeof reportDefaultsSchema> | null>(null);
  const [assignment, setAssignment] = useState("");
  const [defaultsError, setDefaultsError] = useState("");
  const [draft, setDraft] = useState<ReportDraft | null>(null);
  const [draftStopIds, setDraftStopIds] = useState<string[]>([]);
  const [removedStopIds, setRemovedStopIds] = useState<string[]>([]);
  const [savingDraft, setSavingDraft] = useState(false);
  const [vehicleDrafts, setVehicleDrafts] = useState<ReportVehicleCloudDraft[]>([]);
  const [localDrafts, setLocalDrafts] = useState<{ id: string | null; draft: ReportDraft }[]>([]);
  const [currentDraftId, setCurrentDraftId] = useState("");
  const [vehicleOptions, setVehicleOptions] = useState<z.infer<typeof reportVehicleOptionsSchema> | null>(null);
  const [vehicleOptionsError, setVehicleOptionsError] = useState("");
  const [selectedVehicle, setSelectedVehicle] = useState("");
  const [vehiclePickerOpen, setVehiclePickerOpen] = useState(false);
  const [vehicleSearch, setVehicleSearch] = useState("");
  const table = useRef<HTMLTableElement>(null);
  const headerForm = useRef<HTMLFormElement>(null);
  const lock = useRef(false);
  const switchLock = useRef(false);
  const pendingSubmission = useRef<{ key: string; requestId: string; attempted: boolean } | null>(null);
  const dirtyRef = useRef(dirty);
  const draftOwner = useRef<string | null>(null);
  const cloudBase = useRef<ReportVehicleCloudDraft | null | undefined>(null);
  const persistRef = useRef<() => boolean>(() => true);
  const defaultsDraft = useRef<{ serviceDate: string; assignment: string } | null>(null);
  const hasLoaded = useRef(false);
  const dateSelection = useRef(0);
  const selection = useRef<{ date: string; reportId: string | null; draftId: string } | null>(null);
  const resume = useRef<typeof selection.current>(null);
  const selectedVehicleRef = useRef("");
  const vehicleInput = useRef<HTMLInputElement>(null);
  const vehicleTrigger = useRef<HTMLButtonElement>(null);
  function setDirty(value: boolean) { dirtyRef.current = value; setDirtyState(value); }
  function chooseVehicle(value: string) {
    selectedVehicleRef.current = value;
    if (vehicleInput.current) vehicleInput.current.value = value;
    setSelectedVehicle(value);
  }
  function closeVehiclePicker() { setVehiclePickerOpen(false); setVehicleSearch(""); }
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const explicitReportId = hasLoaded.current ? undefined : initialReportId;
    const explicitDate = hasLoaded.current ? undefined : initialDate;
    async function readReport(reportId: string): Promise<DailyReport | null> {
      const response = await fetch(`/api/driver/report-history?reportId=${encodeURIComponent(reportId)}`,
        { cache: "no-store", signal: controller.signal });
      if (response.status === 401) { location.replace("/driver/login"); throw new Error("請重新登录。"); }
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("无法读取历史日報，請刷新重试。");
      const parsed = z.object({ report: reportSchema }).strict().parse(await response.json()).report;
      if (parsed.id !== reportId) throw new Error("历史日報与所选日報不一致。");
      return parsed;
    }
    async function load() {
      try {
        const [response, draftsResponse, identity, target] = await Promise.all([
          fetch("/api/driver/reports", { cache: "no-store", signal: controller.signal }),
          fetch("/api/driver/report-vehicle-drafts", { cache: "no-store", signal: controller.signal }),
          createClient("driver").auth.getUser(),
          explicitReportId !== undefined ? readReport(explicitReportId) : Promise.resolve(null),
        ]);
        if (response.status === 401 || draftsResponse.status === 401) { location.replace("/driver/login"); return; }
        if (identity.error || !identity.data.user) throw new Error("无法确认登录账号，請重新登录后重试。");
        if (!response.ok || !draftsResponse.ok) throw new Error("无法读取日報或草稿，請重试或联系管理员。");
        const result = reportDataSchema.parse(await response.json());
        const clouds = z.object({ drafts: z.array(reportVehicleCloudDraftSchema) }).strict().parse(await draftsResponse.json()).drafts;
        if (explicitReportId !== undefined && !target) throw new Error("日報不存在或无权查看。");
        if (active && document.visibilityState === "visible") {
          draftOwner.current = identity.data.user.id;
          migrateLegacyReportDraftForVehicles(sessionStorage, draftOwner.current, clouds, createDriverRequestId);
          const locals = readReportDrafts(sessionStorage, draftOwner.current);
          const selectedDate = target?.serviceDate ?? explicitDate ?? resume.current?.date ??
            [...result.reports.map(item => item.serviceDate), ...clouds.map(item => item.serviceDate),
              ...locals.map(item => item.draft.serviceDate)].sort((a, b) => b.localeCompare(a))[0] ??
            reportTime(new Date().toISOString()).slice(0, 10);
          const datedReports = await reportsForDate(selectedDate, result.reports, controller.signal);
          for (const item of datedReports) if (!result.reports.some(report => report.id === item.id)) result.reports.push(item);
          if (target && !result.reports.some(report => report.id === target.id)) result.reports.push(target);
          if (!active || controller.signal.aborted || document.visibilityState !== "visible") return;
          const resumeDraft = resume.current?.draftId;
          const resumeReport = resume.current?.reportId;
          let local = locals.find(item => item.id && (target ? item.draft.reportId === target.id :
            resumeDraft ? item.id === resumeDraft : item.draft.serviceDate === selectedDate));
          let cloudDraft = local ? clouds.find(item => item.draftId === local?.id) :
            clouds.find(item => target ? item.reportId === target.id : resumeDraft ? item.draftId === resumeDraft :
              !resumeReport && item.serviceDate === selectedDate);
          let restored: ReportDraft | null = local?.draft ?? (cloudDraft ? localFromCloud(cloudDraft) : null);
          let selectedReport = target ?? (resumeReport ? datedReports.find(item => item.id === resumeReport) ?? null : null) ??
            (restored?.reportId
            ? datedReports.find(item => item.id === restored?.reportId) ?? null
            : !restored && !resume.current && datedReports.length === 1 ? datedReports[0] : null);
          if (restored?.reportId && (!selectedReport || selectedReport.version !== restored.version)) {
            setError("本机或线上草稿对应的日报已变化，草稿未删除，请联系管理员核对。");
            local = undefined; cloudDraft = undefined; restored = null;
            selectedReport = target ?? (datedReports.length === 1 ? datedReports[0] : null);
          }
          cloudBase.current = draftBase(restored, cloudDraft);
          if (restored && cloudBase.current !== undefined) restored = { ...restored, cloudBase: cloudBase.current };
          if (cloudBase.current === undefined)
            setError("本机草稿与线上草稿不一致，已暂停线上保存；请保留本机内容并联系管理员。");
          const selectedDraftId = local?.id ?? cloudDraft?.draftId ?? (resumeDraft && !resumeReport ? resumeDraft : createDriverRequestId());
          setCurrentDraftId(selectedDraftId);
          setVehicleDrafts(clouds); setLocalDrafts(locals);
          chooseVehicle(restored?.fields["report-header/vehicleId"] ?? selectedReport?.vehicleId ?? "");
          setDraft(restored);
          setDraftStopIds(restored?.stopIds ?? []);
          setRemovedStopIds(Object.keys(restored?.fields ?? {}).filter(key => key.startsWith("report-deleted-stop/"))
            .map(key => key.slice("report-deleted-stop/".length)));
          defaultsDraft.current = restored?.reportId === null ? restored : null;
          setSelected(selectedReport?.id ?? null);
          setStarting(!selectedReport);
          setNewDate(selectedDate);
          setAssignment(restored?.assignment ?? "");
          setNotice(restored ? local ? "已恢复本机草稿，可继续填写或提交。"
            : "已恢复线上未完成日报，可在其他设备继续填写。" : "");
          setData(result); setDirty(Boolean(restored)); setBusy(false); hasLoaded.current = true;
          resume.current = null;
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        console.error("Report load failed.", cause);
        if (active) { setError(cause instanceof Error ? cause.message : "无法读取日報，請刷新重试。"); setBusy(false); }
      }
    }
    function revalidate() {
      if (!persistRef.current()) return;
      resume.current = selection.current;
      closeVehiclePicker();
      setDefaults(null); setDefaultsError(""); setError(""); setRevision(v => v + 1);
    }
    function visibility() {
      if (document.visibilityState === "hidden") { persistRef.current(); controller.abort(); }
      else if (!lock.current) revalidate();
    }
    function pageShow(event: PageTransitionEvent) { if (event.persisted) revalidate(); }
    function pageHide() { persistRef.current(); }
    function beforeUnload(event: BeforeUnloadEvent) {
      if (!persistRef.current()) { event.preventDefault(); event.returnValue = ""; }
    }
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pageshow", pageShow);
    window.addEventListener("pagehide", pageHide);
    window.addEventListener("beforeunload", beforeUnload);
    const { data: subscription } = createClient("driver").auth.onAuthStateChange(event => {
      if (event === "SIGNED_OUT") {
        try {
          clearReportDrafts(sessionStorage);
          setDraft(null); setDraftStopIds([]);
        } catch (cause) {
          console.error("Driver report draft removal failed during sign-out.", cause);
        }
        draftOwner.current = null; setDirty(false); setData(null); location.replace("/driver/login");
      }
    });
    const timer = setInterval(() => setNow(Date.now()), 1000);
    void load();
    return () => {
      active = false; controller.abort(); clearInterval(timer); subscription.subscription.unsubscribe();
      document.removeEventListener("visibilitychange", visibility); window.removeEventListener("pageshow", pageShow);
      window.removeEventListener("pagehide", pageHide);
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [revision, initialReportId, initialDate]);
  const report = data?.reports.find(r => r.id === selected);
  const serviceDate = newDate ?? reportTime(new Date(now).toISOString()).slice(0, 10);
  const currentDefaults = defaults?.serviceDate === serviceDate ? defaults : null;
  const garageAddress = "車庫";
  const canLoadDefaults = !report || !report.header?.driverName;
  const draftFields = draft?.reportId === (report?.id ?? null) ? draft.fields : undefined;
  async function discardDraft() {
    try {
      if (draftOwner.current) {
        writeReportDraft(sessionStorage, draftOwner.current, null, currentDraftId);
        setLocalDrafts(readReportDrafts(sessionStorage, draftOwner.current));
      }
      setDraft(null);
      setDraftStopIds([]);
      setRemovedStopIds([]);
      cloudBase.current = null;
      defaultsDraft.current = null;
      return true;
    } catch (cause) {
      console.error("Driver report draft removal failed.", cause);
      setError("无法清除本机草稿，請检查浏览器存储设置后重试。");
      return false;
    }
  }
  function captureDraft(): ReportDraft {
    const fields = captureReportFields(headerForm.current, table.current);
    fields["report-header/vehicleId"] = selectedVehicleRef.current || fields["report-header/vehicleId"] || "";
    if ("report-header/serviceDate" in fields) fields["report-header/serviceDate"] = serviceDate;
    for (const id of removedStopIds) fields[`report-deleted-stop/${id}`] = "1";
    return {
      reportId: report?.id ?? null, version: report?.version ?? 0,
      serviceDate: validDate(serviceDate) ? serviceDate : reportTime(new Date().toISOString()).slice(0, 10),
      starting: !report, assignment, draftId: currentDraftId, stopIds: draftStopIds,
      fields,
      ...(cloudBase.current === undefined ? {} : { cloudBase: cloudBase.current }),
    };
  }
  async function persistCloudDraft(value: ReportDraft) {
    if (value.cloudBase === undefined)
      throw new Error("本机草稿与线上草稿不一致，已暂停线上保存；请保留本机内容并联系管理员。");
    const candidate = reportVehicleCloudDraftSchema.parse({
      draftId: value.draftId,
      reportId: value.reportId, version: value.version, serviceDate: value.serviceDate,
      assignment: value.assignment, fields: value.fields, stopIds: value.stopIds ?? [],
    });
    const response = await fetch("/api/driver/report-vehicle-drafts", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ draft: candidate, expected: value.cloudBase }),
    });
    const result = await response.json();
    if (response.status === 401) { location.replace("/driver/login"); throw new Error("登录状态已失效，請重新登录。"); }
    if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "线上草稿保存失败，請重试。");
    const saved = reportVehicleCloudDraftSchema.parse(result.draft);
    cloudBase.current = saved;
    setVehicleDrafts(current => [saved, ...current.filter(item => item.draftId !== saved.draftId)]);
    return saved;
  }
  function persistLocalDraft(value: ReportDraft) {
    if (!draftOwner.current) throw new Error("Draft account is unavailable.");
    if (!value.draftId) throw new Error("Draft identity is unavailable.");
    writeReportDraft(sessionStorage, draftOwner.current, value, value.draftId);
    setLocalDrafts(readReportDrafts(sessionStorage, draftOwner.current));
  }
  function persistDraft() {
    if (!dirtyRef.current || !data || busy || !headerForm.current || !table.current) return true;
    try {
      if (!draftOwner.current) throw new Error("Draft account is unavailable.");
      const currentDraft = captureDraft();
      persistLocalDraft(currentDraft);
      setDraft(currentDraft);
      return true;
    } catch (cause) {
      console.error("Driver report draft save failed.", cause);
      setError("无法保留本机草稿，請先点“保存草稿”并确认线上保存成功，勿离开页面。");
      return false;
    }
  }
  async function saveBeforeSwitch() {
    if (!dirtyRef.current) return;
    const currentDraft = captureDraft();
    persistLocalDraft(currentDraft);
    const saved = await persistCloudDraft(currentDraft);
    const latest = captureDraft();
    persistLocalDraft({ ...latest, cloudBase: saved });
    if (JSON.stringify(latest.fields) !== JSON.stringify(currentDraft.fields) ||
      JSON.stringify(latest.stopIds) !== JSON.stringify(currentDraft.stopIds)) {
      setDraft({ ...latest, cloudBase: saved });
      throw new Error("保存期间内容发生变化，已保留本机修改，请再次保存后切换。");
    }
  }
  function resetSelection(date: string) {
    setSelected(null); setStarting(true); setNewDate(date);
    setCurrentDraftId(createDriverRequestId()); cloudBase.current = null;
    setDraft(null); setDraftStopIds([]); setRemovedStopIds([]);
    setAssignment(""); chooseVehicle(""); closeVehiclePicker(); defaultsDraft.current = null; setDirty(false);
    setError(""); setNotice("");
  }
  async function selectReportDate(date: string) {
    if (!validDate(date) || !data || saving || savingDraft || switchLock.current) return;
    const request = ++dateSelection.current;
    if (date === serviceDate) return;
    setError(""); setNotice("");
    switchLock.current = true; setSavingDraft(true);
    try {
      await saveBeforeSwitch();
      const selectedReports = await reportsForDate(date, data.reports);
      if (request !== dateSelection.current) return;
      setData(current => current ? { ...current, reports: [
        ...current.reports.filter(item => item.serviceDate !== date), ...selectedReports,
      ] } : current);
      setDefaults(null); setDefaultsError(""); setVehicleOptions(null);
      resetSelection(date);
      if (selectedReports.length === 1 && !vehicleDrafts.some(item => item.serviceDate === date) &&
        !localDrafts.some(item => item.draft.serviceDate === date)) {
        setSelected(selectedReports[0].id);
        chooseVehicle(selectedReports[0].vehicleId ?? "");
        setStarting(false);
      }
    } catch (cause) {
      console.error("Driver report date selection failed.", cause);
      setError(cause instanceof Error ? cause.message : "无法读取所选日期的日報。");
    } finally { switchLock.current = false; setSavingDraft(false); }
  }
  function queueDraft() { queueMicrotask(() => persistRef.current()); }
  function handleDraftEdit() {
    setNotice("");
    setError("");
    queueDraft();
  }
  async function startNewReport() {
    if (saving || savingDraft || switchLock.current || !data) return;
    switchLock.current = true; setSavingDraft(true);
    try {
      await saveBeforeSwitch();
      resetSelection(serviceDate);
    } catch (cause) {
      console.error("Driver report new draft failed.", cause);
      setError(cause instanceof Error ? cause.message : "无法保存当前草稿，请重试。");
    } finally { switchLock.current = false; setSavingDraft(false); }
  }
    async function selectSavedReport(item: DailyReport) {
      if (saving || savingDraft || switchLock.current || !data || (selected === item.id && !dirty)) return;
      switchLock.current = true; setSavingDraft(true);
      try {
        await saveBeforeSwitch();
        resetSelection(item.serviceDate);
        chooseVehicle(item.vehicleId ?? "");
        setSelected(item.id); setStarting(false);
      } catch (cause) {
        console.error("Driver report selection failed.", cause);
        setError(cause instanceof Error ? cause.message : "无法保存当前草稿，请重试。");
      } finally { switchLock.current = false; setSavingDraft(false); }
    }
    async function selectSavedDraft(id: string, switching = true) {
      if (saving || (switching && (savingDraft || switchLock.current)) || !data || id === currentDraftId) return;
      if (switching) { switchLock.current = true; setSavingDraft(true); }
      try {
        if (switching) await saveBeforeSwitch();
        if (!draftOwner.current) throw new Error("无法确认草稿所属账号。");
        const local = readReportDraft(sessionStorage, draftOwner.current, id);
        const cloud = vehicleDrafts.find(item => item.draftId === id);
        const restored = local ?? (cloud ? localFromCloud(cloud) : null);
        if (!restored) throw new Error("草稿不存在，请刷新后重试。");
        const linked = restored.reportId ? data.reports.find(item => item.id === restored.reportId) : null;
        if (restored.reportId && (!linked || linked.version !== restored.version))
          throw new Error("草稿对应的日报已变化，草稿未删除，请联系管理员核对。");
        cloudBase.current = draftBase(restored, cloud);
        setCurrentDraftId(id); setSelected(linked?.id ?? null); setStarting(!linked);
        chooseVehicle(restored.fields["report-header/vehicleId"] ?? linked?.vehicleId ?? "");
        setNewDate(restored.serviceDate); setAssignment(restored.assignment);
        setDraft(restored); setDraftStopIds(restored.stopIds ?? []);
        setRemovedStopIds(Object.keys(restored.fields).filter(key => key.startsWith("report-deleted-stop/"))
          .map(key => key.slice("report-deleted-stop/".length)));
        defaultsDraft.current = restored.reportId === null ? restored : null;
        setDirty(true);
        setNotice("已恢复草稿，可继续填写。");
        setError(cloudBase.current === undefined
          ? "本机草稿与线上草稿不一致，已暂停线上保存；请保留本机内容并联系管理员。" : "");
      } catch (cause) {
        console.error("Driver draft selection failed.", cause);
        setError(cause instanceof Error ? cause.message : "无法读取草稿，请重试。");
      } finally { if (switching) { switchLock.current = false; setSavingDraft(false); } }
    }
  async function deleteDraft(id: string) {
    if (!draftOwner.current || saving || savingDraft || switchLock.current || !data) return;
    const cloud = vehicleDrafts.find(item => item.draftId === id);
    const local = readReportDraft(sessionStorage, draftOwner.current, id);
    if (!cloud && !local) return;
    const linked = data.reports.find(item => item.id === (cloud?.reportId ?? local?.reportId));
    if (!window.confirm(linked ? "确定删除这份未提交的修改草稿？已提交日报不会删除。" :
      "确定删除这份草稿？删除后无法恢复。")) return;
    switchLock.current = true; setSavingDraft(true);
    try {
      if (cloud) {
        const response = await fetch("/api/driver/report-vehicle-drafts", {
          method: "DELETE", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expected: cloud }),
        });
        const result = await response.json();
        if (response.status === 401) { location.replace("/driver/login"); throw new Error("登录状态已失效，請重新登录。"); }
        if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "无法删除线上草稿，请重试。");
      }
      writeReportDraft(sessionStorage, draftOwner.current, null, id);
      setLocalDrafts(readReportDrafts(sessionStorage, draftOwner.current));
      setVehicleDrafts(current => current.filter(item => item.draftId !== id));
      if (id === currentDraftId) {
        const next = vehicleDrafts.find(item => item.draftId !== id && item.serviceDate === serviceDate)?.draftId ??
          localDrafts.find(item => item.id && item.id !== id && item.draft.serviceDate === serviceDate)?.id;
        if (next) {
          setDirty(false);
          await selectSavedDraft(next, false);
        } else if (linked) {
          resetSelection(serviceDate); setSelected(linked.id); chooseVehicle(linked.vehicleId ?? ""); setStarting(false);
        } else {
          resetSelection(serviceDate);
        }
      }
      setNotice("草稿已删除。");
    } catch (cause) {
      console.error("Driver report draft deletion failed.", cause);
      setError(cause instanceof Error ? cause.message : "草稿删除失败，请重试。");
    } finally { switchLock.current = false; setSavingDraft(false); }
  }
  useEffect(() => {
    if (busy || saving || dirty || starting) return;
    const controller = new AbortController();
    let active = true;
    let loading = false;
    async function refreshSavedReports() {
      if (loading || dirtyRef.current || lock.current || document.visibilityState !== "visible") return;
      loading = true;
      try {
        const response = await fetch("/api/driver/reports", { cache: "no-store", signal: controller.signal });
        if (response.status === 401) { location.replace("/driver/login"); return; }
        if (!response.ok) throw new Error("日報同步失败，請刷新核对最新車両番号。");
        const result = reportDataSchema.parse(await response.json());
        // driver_reports returns up to 31 reports; fewer means the list is complete.
        const datedReports = result.reports.length < 31
          ? result.reports.filter(item => item.serviceDate === serviceDate)
          : await reportsForDate(serviceDate, result.reports, controller.signal);
        result.reports = [...result.reports.filter(item => item.serviceDate !== serviceDate), ...datedReports];
        if (selected && !result.reports.some(item => item.id === selected)) {
          const detail = await fetch(`/api/driver/report-history?reportId=${encodeURIComponent(selected)}`,
            { cache: "no-store", signal: controller.signal });
          if (detail.status === 401) { location.replace("/driver/login"); return; }
          if (!detail.ok) throw new Error("历史日報同步失败，請刷新核对。");
          const saved = z.object({ report: reportSchema }).strict().parse(await detail.json()).report;
          if (saved.id !== selected) throw new Error("历史日報与所选日報不一致。");
          result.reports.push(saved);
        }
        if (active && !dirtyRef.current && !lock.current && document.visibilityState === "visible") {
          setData(result); setError("");
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        console.error("Driver report synchronization failed.", cause);
        if (active) setError("日報同步失败，請刷新核对最新車両番号。");
      } finally { loading = false; }
    }
    const timer = setInterval(() => void refreshSavedReports(), 10_000);
    return () => { active = false; controller.abort(); clearInterval(timer); };
  }, [busy, saving, dirty, starting, selected, serviceDate]);
  useEffect(() => {
    if (!canLoadDefaults) return;
    const controller = new AbortController();
    let active = true;
    async function loadDefaults() {
      try {
        const response = await fetch(`/api/driver/report-defaults?date=${encodeURIComponent(serviceDate)}`,
          { cache: "no-store", signal: controller.signal });
        if (response.status === 401) { location.replace("/driver/login"); return; }
        if (!response.ok) throw new Error("无法读取当天訂単和車库，請重试。");
        const result = reportDefaultsSchema.parse(await response.json());
        if (result.serviceDate !== serviceDate) throw new Error("日報默认信息日期不匹配。");
        if (active && document.visibilityState === "visible") {
          setDefaults(result); setDefaultsError("");
          const restored = defaultsDraft.current;
          setAssignment(restored?.serviceDate === serviceDate ? restored.assignment : "");
          defaultsDraft.current = null;
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        console.error("Driver report defaults load failed.", cause);
        if (active) setDefaultsError("无法读取当天訂単和車库，請点“刷新日報”重试。");
      }
    }
    void loadDefaults();
    return () => { active = false; controller.abort(); };
  }, [canLoadDefaults, serviceDate, revision]);
  useEffect(() => {
    const controller = new AbortController();
    async function loadOptions() {
      try {
        const response = await fetch(`/api/driver/report-vehicle-options?date=${encodeURIComponent(serviceDate)}`,
          { cache: "no-store", signal: controller.signal });
        if (response.status === 401) { location.replace("/driver/login"); return; }
        if (!response.ok) throw new Error("无法确认车辆或当天订单，请刷新重试。");
        const result = reportVehicleOptionsSchema.parse(await response.json());
        if (result.serviceDate !== serviceDate) throw new Error("车辆查询日期不匹配。");
        if (!controller.signal.aborted) { setVehicleOptions(result); setVehicleOptionsError(""); }
      } catch (cause) {
        if (controller.signal.aborted) return;
        console.error("Driver report vehicle options failed.", cause);
        setVehicleOptions(null); setVehicleOptionsError("无法确认车辆或当天订单，请刷新重试。");
      }
    }
    void loadOptions();
    return () => controller.abort();
  }, [serviceDate, revision]);
  useEffect(() => {
    selection.current = { date: serviceDate, reportId: selected, draftId: currentDraftId };
    persistRef.current = persistDraft;
  });
  function readHeader(force = false, snapshot?: FormData) {
    if (!headerForm.current || (!force && !headerForm.current.reportValidity())) throw new Error("請检查日期、点呼時間、車両番号、運転手和客数。");
    const fields = snapshot ?? new FormData(headerForm.current);
    const previous = report?.header;
    const dateValue = String(fields.get("serviceDate") ?? "");
    const headerServiceDate = validDate(dateValue) ? dateValue : report?.serviceDate ?? serviceDate;
    const clock = (name: string, previousValue?: string | null) => {
      const value = formatManualClock(String(fields.get(name) ?? ""));
      return !value ? null : /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : force ? previousValue ?? null : value;
    };
    const dutyStartTime = clock("dutyStartTime", previous?.dutyStartTime);
    const dutyEndTime = clock("dutyEndTime", previous?.dutyEndTime);
    const passengerValue = fields.get("passengerCount");
    const passengerCount = passengerValue === "" ? null : Number(passengerValue);
    const vehicleId = String(fields.get("vehicleId") ?? "");
    const vehicle = vehicleOptions?.vehicles.find(item => item.id === vehicleId);
    if (vehicleId && !vehicle && vehicleId !== report?.vehicleId)
      throw new Error("请选择本地区运营中的车辆。");
    const vehicleValue = vehicle?.plate ?? (vehicleId === (report?.vehicleId ?? "") ? report?.header?.vehicleNumber ?? "" : "");
    const driverValue = String(fields.get("driverName") ?? "");
    const header = { serviceDate: headerServiceDate,
      dutyStartTime, dutyEndTime,
      dutyStartDate: dutyStartTime ? headerServiceDate : null,
      dutyEndDate: dutyEndTime ? defaultDutyEndDate(headerServiceDate, dutyStartTime ?? "", dutyEndTime) : null,
      vehicleNumber: vehicleValue.length <= 100 ? vehicleValue : force ? previous?.vehicleNumber ?? "" : vehicleValue,
      driverName: driverValue.length <= 100 ? driverValue : force ? previous?.driverName ?? "" : driverValue,
      passengerCount: passengerCount === null || (Number.isInteger(passengerCount) && passengerCount >= 0 && passengerCount <= 999)
        ? passengerCount : force ? previous?.passengerCount ?? null : passengerCount };
    return force ? reportHeaderShapeSchema.parse(header) : reportHeaderSchema.parse(header);
  }
  async function saveDraft(value?: ReportDraft) {
    if (!headerForm.current || !table.current || !data || saving || savingDraft || switchLock.current) return;
    try {
      formatManualTimes(table.current);
      const localDraft = value ?? captureDraft();
      setSavingDraft(true);
      try { persistLocalDraft(localDraft); }
      catch (cause) {
        console.error("Driver report local draft save failed.", cause);
        setError("本机草稿保存失败，正在尝试保存到线上。");
      }
      const saved = await persistCloudDraft(localDraft);
      const latest = captureDraft();
      const synchronized = { ...latest, cloudBase: saved };
      setDraft(synchronized);
      let localSynchronized = true;
      try { persistLocalDraft(synchronized); }
      catch (cause) {
        localSynchronized = false;
        console.error("Driver report local draft synchronization failed.", cause);
        setError("线上草稿已保存，但本机草稿同步失败。");
      }
      setDirty(true);
      if (JSON.stringify(latest.fields) !== JSON.stringify(localDraft.fields) ||
        JSON.stringify(latest.stopIds) !== JSON.stringify(localDraft.stopIds)) {
        setError(localSynchronized ? "保存期间内容发生变化，已保留本机修改，请再次保存。" :
          "保存期间内容发生变化，但本机保存失败，请勿离开页面并再次保存。");
        return false;
      }
      setNotice(report ? "修改已保存为草稿，后台仍显示已提交版本。" : "草稿已保存，尚未提交。");
      return true;
    } catch (cause) {
      console.error("Driver report draft save failed.", cause);
      setError(cause instanceof Error ? cause.message : "日报草稿保存失败。");
      return false;
    } finally { setSavingDraft(false); }
  }
  async function submitReport() {
    if (!headerForm.current || !table.current || !data || saving || savingDraft || lock.current || switchLock.current) return;
    formatManualTimes(table.current);
    const snapshot = captureDraft();
    const cloudDraft = reportVehicleCloudDraftSchema.parse({
      draftId: snapshot.draftId,
      reportId: snapshot.reportId, version: snapshot.version, serviceDate: snapshot.serviceDate,
      assignment: snapshot.assignment, fields: snapshot.fields, stopIds: snapshot.stopIds ?? [],
    });
    let command: z.infer<typeof reportVehicleSubmitSchema>;
    try {
      if (!vehicleOptions || vehicleOptions.serviceDate !== serviceDate)
        throw new Error("无法确认车辆或当天订单，请刷新重试。");
      const vehicleId = String(new FormData(headerForm.current).get("vehicleId") ?? "") || null;
      if (!report && !vehicleId) throw new Error("请选择车辆后提交。");
      const header = readHeader();
      const departureForm = table.current.querySelector<HTMLFormElement>(
        report ? "form[data-departure]" : "#report-checkout");
      if (!departureForm) throw new Error("开始地点表格不可用，請刷新重试。");
      let base = report;
      if (!base) {
        const fields = new FormData(departureForm);
        const clock = formatManualClock(String(fields.get("departedAt") ?? ""));
        const departedAt = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clock)
          ? fromJapanInput(`${serviceDate}T${clock}`) : null;
        const kmText = String(fields.get("km") ?? "").trim();
        const address = String(fields.get("address") ?? "").trim();
        if (!departedAt || !address || !kmText) throw new Error("請填写开始地点地址、公里数和出发时间。");
        base = { id: createDriverRequestId(), serviceDate, version: 1, departedAt,
          departureAddress: address, departureKm: Number(kmText), returnedAt: null,
          returnAddress: null, returnKm: null, stops: [], rests: [] };
      }
      const dated = reportOnDate(base, header.serviceDate);
      const departure = departureFromForm(dated, new FormData(departureForm));
      let previous = departure.departedAt;
      const pendingStops = draftStopIds.filter(id => !dated.stops.some(stop => stop.id === id)).map(id => ({
        id, address: "", arrivedAt: null, arrivedKm: null, departedAt: null, departedKm: null, plannedKm: null,
      }));
      const stops = [...dated.stops.filter(stop => !removedStopIds.includes(stop.id)), ...pendingStops].map(stop => {
        const form = table.current?.querySelector<HTMLFormElement>(`form[data-stop-id="${stop.id}"]`);
        if (!form) throw new Error("经由地表格不可用，請刷新重试。");
        const value = stopFromForm(stop, new FormData(form), previous);
        previous = value.departedAt ?? value.arrivedAt ?? previous;
        return value;
      }).filter(stop => !isBlankReportStop(stop));
      if (stops.some(stop => !stop.address.trim() || !stop.arrivedAt || !stop.departedAt ||
        stop.arrivedKm === null || stop.departedKm === null))
        throw new Error("請补齐已填写经由地的地址、公里数、到着和出発时间。");
      const returnForm = table.current.querySelector<HTMLFormElement>("form[data-return]");
      if (!returnForm) throw new Error("结束地点表格不可用，請刷新重试。");
      const returned = returnFromForm(dated, new FormData(returnForm), previous);
      if (!returned) throw new Error("請填写结束地点地址、公里数和时间。");
      const timeError = reportTimeOrderError({ header, departedAt: departure.departedAt, returnedAt: returned.returnedAt });
      if (timeError) throw new Error(timeError);
      let confirmNoOrders = false;
      if (!vehicleOptions.hasOrders) {
        if (!window.confirm("当天没有有效订单，是否确认仍要提交日报？")) {
          await saveDraft(snapshot);
          return;
        }
        confirmNoOrders = true;
      }
      const value = { reportId: report?.id ?? null, expectedVersion: report?.version ?? 0,
        vehicleId, confirmNoOrders, draft: cloudDraft, payload: { header, departure, return: returned, stops } };
      const key = JSON.stringify(value);
      if (pendingSubmission.current?.key !== key)
        pendingSubmission.current = { key, requestId: createDriverRequestId(), attempted: false };
      const parsed = reportVehicleSubmitSchema.safeParse({ ...value, requestId: pendingSubmission.current.requestId });
      if (!parsed.success) throw new Error("請检查地址、公里数和时间的格式。");
      command = parsed.data;
    } catch (cause) {
      if (await saveDraft(snapshot))
        setError(cause instanceof Error ? cause.message : "日报内容不完整，請检查。");
      return;
    }
    const alreadyPending = pendingSubmission.current?.attempted ?? false;
    lock.current = true;
    try {
      // Saving the draft must happen before the first attempt, but not before a retry
      // whose previous response may have been lost after the transaction committed.
      if (!alreadyPending && !await saveDraft(snapshot)) return;
      setSaving(true); setError(""); setNotice("");
      if (pendingSubmission.current) pendingSubmission.current.attempted = true;
      const response = await fetch("/api/driver/report-vehicle-submit", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command),
      });
      const result = await response.json();
      if (!response.ok) {
        if ([400, 401, 403, 404, 409, 422].includes(response.status)) pendingSubmission.current = null;
        if (result.needsOrderConfirmation === true)
          setVehicleOptions(current => current?.serviceDate === serviceDate ? { ...current, hasOrders: false } : current);
        throw new Error(typeof result.error === "string" ? result.error : "日报提交未获确认，请重试。");
      }
      const updated = reportSchema.parse(result.report);
      pendingSubmission.current = null;
      const localCleared = await discardDraft();
      setDirty(false); setSelected(updated.id); setStarting(false); setRemovedStopIds([]);
      setVehicleDrafts(current => current.filter(item => item.draftId !== currentDraftId));
      setData(current => current ? { ...current,
        reports: [updated, ...current.reports.filter(item => item.id !== updated.id)] } : current);
      setNotice(localCleared ? "日报已提交，管理员可以查看。" :
        "日报已提交，但本机旧草稿未能清除；请联系管理员核对。");
    } catch (cause) {
      console.error("Driver report submission failed.", cause);
      setError(cause instanceof Error ? cause.message : "日报提交未获确认，请重试。");
    } finally { lock.current = false; setSaving(false); }
  }
  const addDraftStop: Save = async action => {
    if (action !== "add_stop" || draftStopIds.length >= 100) return false;
    setDraftStopIds(current => [...current, createDriverRequestId()]);
    setDirty(true);
    return true;
  };
  async function removeDraftStop(stopId: string) {
    setDraftStopIds(current => current.filter(id => id !== stopId));
    setDirty(true);
  }
  const totals = report ? reportTotals(report, now) : null;
  async function removeStop(stopId: string) {
    if (!report?.stops.some(item => item.id === stopId)) return;
    setRemovedStopIds(current => [...current, stopId]);
    setDirty(true);
  }
  const dayDrafts = new Map<string, { fields: Record<string, string>; reportId: string | null }>();
  for (const item of vehicleDrafts) if (item.serviceDate === serviceDate)
    dayDrafts.set(item.draftId, { fields: item.fields, reportId: item.reportId });
  for (const item of localDrafts) if (item.id && item.draft.serviceDate === serviceDate)
    dayDrafts.set(item.id, { fields: item.draft.fields, reportId: item.draft.reportId });
  const activeVehicle = vehicleOptions?.serviceDate === serviceDate
    ? vehicleOptions.vehicles.find(vehicle => vehicle.id === selectedVehicle) : undefined;
  const historicalVehicle = report?.vehicleId && vehicleOptions?.serviceDate === serviceDate &&
    !vehicleOptions.vehicles.some(item => item.id === report.vehicleId)
    ? { id: report.vehicleId, plate: report.header?.vehicleNumber ?? "", name: "历史车辆" } : undefined;
  const vehicleChoices = [...(historicalVehicle ? [historicalVehicle] : []), ...(vehicleOptions?.serviceDate === serviceDate
    ? vehicleOptions.vehicles : [])].filter(vehicle =>
      `${vehicle.plate} ${vehicle.name}`.toLocaleLowerCase().includes(vehicleSearch.trim().toLocaleLowerCase()));
  const vehicleLabel = activeVehicle ? `${activeVehicle.plate || "未登记车牌"} · ${activeVehicle.name}` :
    historicalVehicle && historicalVehicle.id === selectedVehicle ? `${historicalVehicle.plate || "历史车辆"}（历史车辆）` :
    report && !report.vehicleId ? `保留历史车牌：${report.header?.vehicleNumber || "待核对"}` : "请选择车辆";
  return <main className={`driver-main ${styles.report}`} onInput={handleDraftEdit} onChange={handleDraftEdit} onBlur={queueDraft}>
    <DriverNavigation active="report" busy={saving || savingDraft}
      canLeave={() => !lock.current && !switchLock.current && !savingDraft && persistDraft()} />
    {returnMonth && <Link className="driver-link" href={`/driver/history?month=${encodeURIComponent(returnMonth)}`}
      onClick={event => {
        if (saving || savingDraft || lock.current || switchLock.current || !persistDraft()) event.preventDefault();
      }}>‹ 返回日歴</Link>}
    <div className="driver-toolbar">
      <button className="driver-link" disabled={saving || savingDraft} onClick={() => {
        if (lock.current || switchLock.current) return;
        if (dirty && !window.confirm("刷新会放弃本机尚未保存的修改，已保存的线上草稿会保留。是否继续？")) return;
        void (async () => {
          if (!await discardDraft()) return;
          resume.current = selection.current;
          setDirty(false);
          setData(null); setDefaults(null); setAssignment(""); setDefaultsError(""); setBusy(true); setError(""); setRevision(v => v + 1);
        })();
      }}>刷新日報</button>
      <button className="driver-link" disabled={saving || savingDraft || busy || !data}
        title={busy || !data ? "日报加载完成后可新建" : undefined}
        aria-label={busy || !data ? "新建日报（日报加载完成后可新建）" :
          "新建日报"}
        onClick={() => { void startNewReport(); }}>＋ 新建日报</button>
    </div>
    {error && <p className="driver-error" role="alert">{error}</p>}
    {data && !busy && <p className="driver-muted" role="status">{report
      ? dirty ? "已提交（有未提交修改）" : "已提交"
      : "草稿（尚未提交）"}</p>}
    {busy ? <p className="driver-empty">正在读取日報…</p> : data && <>
      {(data.reports.some(item => item.serviceDate === serviceDate) || dayDrafts.size > 0) &&
        <section className="driver-card" aria-label="当天日报和草稿">
          <h2>当天日报和草稿</h2>
          <div className={styles.reportChoices}>
          {data.reports.filter(item => item.serviceDate === serviceDate).map(item => {
            const current = selected === item.id && !draft;
            return <button type="button" className={styles.reportChoice} key={item.id}
              aria-current={current ? "true" : undefined} disabled={saving || savingDraft}
              onClick={() => void selectSavedReport(item)}>
              <span>已提交 · {item.header?.vehicleNumber || "车牌待核对"}</span>
              {current && <small>当前选中</small>}
            </button>;
          })}
          {[...dayDrafts].map(([id, item], index) => {
            const vehicleId = item.fields["report-header/vehicleId"];
            const label = vehicleOptions?.vehicles.find(vehicle => vehicle.id === vehicleId)?.plate ||
              (item.reportId ? data.reports.find(report => report.id === item.reportId)?.header?.vehicleNumber : "") ||
              "车辆待选择";
            const current = currentDraftId === id;
            return <div className={styles.draftChoice} key={id}>
              <button type="button" className={styles.reportChoice} aria-label={`草稿 ${index + 1} · ${label}`}
                aria-current={current ? "true" : undefined}
                disabled={saving || savingDraft} onClick={() => void selectSavedDraft(id)}>
                <span>草稿 {index + 1} · {label}</span>{current && <small>当前选中</small>}
              </button>
              <button type="button" className={styles.deleteDraft} aria-label={`删除草稿 ${index + 1}`}
                disabled={saving || savingDraft} onClick={() => void deleteDraft(id)}>删除</button>
            </div>;
          })}
          </div>
        </section>}
      <section key={currentDraftId} className="driver-card driver-stops driver-report-card" aria-label="日報">
        <form id="report-header" ref={headerForm} key={`header-${report?.id ?? "new"}-${report?.version ?? 0}-${report?.header?.vehicleNumber ?? ""}-${report?.header?.assignmentId ?? ""}`} className="driver-report-header"
          aria-label="日報基本信息" onInput={() => setDirty(true)} onSubmit={e => { e.preventDefault(); void saveDraft(); }}>
        {!report && !currentDefaults && !defaultsError && <p role="status">正在读取当天訂単和車库…</p>}
        {!report && defaultsError && <p className="driver-error" role="alert">{defaultsError}</p>}
        {vehicleOptionsError && <p className="driver-error" role="alert">{vehicleOptionsError}</p>}
        <div className={styles.dateAndPassengers}>
          <label className={styles.dateField}>日期<input name="serviceDate" aria-label="日期" type="date" required
            disabled={saving || savingDraft} value={report?.serviceDate ?? serviceDate}
            onChange={e => selectReportDate(e.target.value)} /></label>
          <label>客数<input key={`passengers-${report?.id ?? serviceDate}`} name="passengerCount" aria-label="客数" type="number"
            inputMode="numeric" min="0" max="999" step="1" disabled={saving || savingDraft}
            defaultValue={draftFields?.["report-header/passengerCount"] ?? report?.header?.passengerCount ?? ""} /></label>
        </div>
        <div className={styles.driverFields}>
          <div className={styles.vehicleField}>
            <span id="driver-report-vehicle-label">車両番号</span>
            <input ref={vehicleInput} type="hidden" name="vehicleId" value={selectedVehicle} />
            <button ref={vehicleTrigger} type="button" className={styles.vehicleTrigger} aria-label="車両番号"
              aria-labelledby="driver-report-vehicle-label driver-report-vehicle-value"
              aria-expanded={vehiclePickerOpen} aria-controls="driver-report-vehicles"
              disabled={saving || savingDraft || vehicleOptions?.serviceDate !== serviceDate}
              onClick={() => { if (vehiclePickerOpen) closeVehiclePicker(); else setVehiclePickerOpen(true); }}>
              <span id="driver-report-vehicle-value">{vehicleLabel}</span><span aria-hidden="true">⌄</span>
            </button>
            {vehiclePickerOpen && <div className={styles.vehiclePicker}
              onKeyDown={event => {
                if (event.key === "Escape") { closeVehiclePicker(); event.currentTarget.parentElement?.querySelector("button")?.focus(); }
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')];
                  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
                  const next = event.key === "ArrowDown" ? (current + 1) % buttons.length :
                    (current <= 0 ? buttons.length - 1 : current - 1);
                  if (buttons[next]) { event.preventDefault(); buttons[next].focus(); }
                }
              }}>
              {(vehicleOptions?.vehicles.length ?? 0) > 5 && <input type="search" aria-label="搜索车辆" placeholder="搜索车牌或车辆名称"
                value={vehicleSearch} onInput={event => event.stopPropagation()}
                onChange={event => { event.stopPropagation(); setVehicleSearch(event.target.value); }} />}
              <div id="driver-report-vehicles" role="listbox" aria-label="选择车辆">
                <button type="button" role="option" aria-selected={!selectedVehicle}
                  onClick={() => { chooseVehicle(""); setDirty(true); closeVehiclePicker(); vehicleTrigger.current?.focus(); queueDraft(); }}>请选择车辆</button>
                {vehicleChoices.map(vehicle => <button type="button" role="option" key={vehicle.id}
                  aria-selected={selectedVehicle === vehicle.id}
                  onClick={() => { chooseVehicle(vehicle.id); setDirty(true); closeVehiclePicker(); vehicleTrigger.current?.focus(); queueDraft(); }}>
                  <span>{vehicle.plate || "未登记车牌"}</span><small>{vehicle.name}</small>
                </button>)}
                {vehicleChoices.length === 0 && <p>没有匹配的车辆</p>}
              </div>
            </div>}
          </div>
          <label>運転手<input key={report ? report.header?.driverName ?? "" : `${serviceDate}-${currentDefaults?.driverName ?? ""}`} name="driverName" aria-label="運転手"
            maxLength={100} disabled={saving || savingDraft}
            defaultValue={draftFields?.["report-header/driverName"] ?? report?.header?.driverName ?? currentDefaults?.driverName ?? ""} /></label>
        </div>
        <div className={styles.dutyTimes}>
          <DriverReportDutyRows key={`duty-start-${report?.id ?? serviceDate}-${report?.version ?? 0}`}
            position="start" header={report?.header}
            disabled={saving || savingDraft} draft={draftFields} />
          <DriverReportDutyRows key={`duty-end-${report?.id ?? serviceDate}-${report?.version ?? 0}`}
            position="end" header={report?.header}
            disabled={saving || savingDraft} draft={draftFields} />
        </div>
        </form>
        <table ref={table} className="driver-stop-table driver-sheet" onInput={e => {
          if (e.target instanceof HTMLInputElement && (e.target.form?.id === "report-header" || e.target.form?.id === "report-checkout" ||
            e.target.form?.dataset.stopId || e.target.form?.hasAttribute("data-departure") || e.target.form?.hasAttribute("data-return"))) setDirty(true);
        }}>
          <caption className="driver-report-caption">乗務記録</caption>
          <colgroup><col className="driver-col-label" /><col className="driver-col-address" /><col className="driver-col-km" />
            <col className="driver-col-time" /><col className="driver-col-time" /></colgroup>
          <thead><tr><th scope="col">项目</th><th scope="col">地址</th><th scope="col">公里数</th>
            <th scope="col">到着</th><th scope="col">出発</th></tr></thead>
          {!report && <LocationRows key={`${serviceDate}-${currentDraftId}`} locationKey={`${serviceDate}-${currentDraftId}`}
            fields={draftFields} disabled={saving || savingDraft} />}
          {report && <>
          <DepartureRow key={`departure-${report.id}`} report={report} depotAddress={garageAddress}
            disabled={saving || savingDraft} saveChanges={async () => { await saveDraft(); }} fields={draftFields} />
          {report.stops.filter(stop => !removedStopIds.includes(stop.id)).map((stop, i) => <StopRow key={`${report.id}-${stop.id}`} stop={stop} index={i}
            disabled={saving || savingDraft} saveChanges={async () => { await saveDraft(); }} removeStop={removeStop}
           allowDelete fields={draftFields} />)}
          </>}
          {draftStopIds.filter(stopId => !report?.stops.some(stop => stop.id === stopId))
            .map((stopId, index) => <DraftStopRow key={stopId} stopId={stopId}
              index={index + (report?.stops.filter(stop => !removedStopIds.includes(stop.id)).length ?? 0)}
              disabled={saving || savingDraft} fields={draftFields} remove={removeDraftStop} />)}
          {report && <ReturnRow key={`return-${report.id}`} report={report} depotAddress={garageAddress}
            disabled={saving || savingDraft} saveChanges={async () => { await saveDraft(); }} fields={draftFields} />}
          {!report && <NewReturnRow disabled={saving || savingDraft} fields={draftFields} />}
          <AddStopForm key={`add-draft-stop-${serviceDate}`}
            disabled={saving || savingDraft || (report?.stops.length ?? 0) - removedStopIds.length + draftStopIds.length >= 100}
            save={addDraftStop} />
        </table>
      </section>
      {notice && <p className="driver-muted" role="status">{notice}</p>}
      {report && <>
        <section className="driver-card">
          <h2>本次汇総</h2>
          <div className="driver-row"><span>当日公里数</span><strong>{totals!.distance === null ? "归库后计算" : `${totals!.distance} km`}</strong></div>
          <div className="driver-row"><span>休憩時間</span><strong>{durationLabel(totals!.restMs)}</strong></div>
          <div className="driver-row"><span>拘束時間{!report.returnedAt && "（进行中）"}</span><strong>{durationLabel(totals!.elapsedMs)}</strong></div>
        </section>
      </>}
        <div className={styles.floatingActions} role="group" aria-label="日報保存和提交">
          <button type="button" className="driver-button driver-secondary" disabled={saving || savingDraft || Boolean(report && !dirty)}
            onClick={() => void saveDraft()}>
            {savingDraft ? "保存中…" : "保存草稿"}
          </button>
          <button type="button" className="driver-button" disabled={saving || savingDraft || Boolean(report && !dirty)}
            onClick={() => void submitReport()}>
            {saving ? "提交中…" : "提交日报"}
          </button>
        </div>
    </>}
  </main>;
}
