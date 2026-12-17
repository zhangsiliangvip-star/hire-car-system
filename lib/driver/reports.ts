import { z } from "zod";
import { reportCloudDraftSchema, reportVehicleCloudDraftSchema } from "@/lib/driver/report-draft";

const address = z.string().trim().min(1).max(300);
const odometer = z.number().min(0).max(9999999).multipleOf(0.1);
const instant = z.iso.datetime({ offset: true });
const headerFields = {
  assignmentId: z.uuid().nullable().optional(),
  dutyStartDate: z.iso.date().nullable().optional(),
  dutyEndDate: z.iso.date().nullable().optional(),
  dutyStartTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable().optional(),
  dutyEndTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable().optional(),
  vehicleNumber: z.string().trim().max(100),
  driverName: z.string().trim().max(100),
  passengerCount: z.number().int().min(0).max(999).nullable(),
};
export const reportHeaderShapeSchema = z.object({ serviceDate: z.iso.date(), ...headerFields,
  vehicleBaseline: z.string().max(100).optional(),
}).strict();
export const reportHeaderSchema = reportHeaderShapeSchema.superRefine((h, ctx) => {
  if ((h.dutyStartDate && !h.dutyStartTime) || (h.dutyEndDate && !h.dutyEndTime) ||
    (h.dutyStartDate && h.dutyEndDate && h.dutyStartTime && h.dutyEndTime &&
      `${h.dutyEndDate}T${h.dutyEndTime}` < `${h.dutyStartDate}T${h.dutyStartTime}`)) {
    ctx.addIssue({ code: "custom", message: "請检查点呼日期和時間先后。" });
  }
});
export const reportStopSchema = z.object({
  id: z.uuid(), address: z.string().trim().max(300),
  arrivedAt: instant.nullable(), arrivedKm: odometer.nullable(),
  departedAt: instant.nullable(), departedKm: odometer.nullable(),
  plannedKm: odometer.nullable().optional(),
}).strict().refine(v => (!(v.arrivedAt || v.departedAt) || v.address.length > 0));
export const reportSubmitSchema = z.object({
  reportId: z.uuid().nullable(),
  expectedVersion: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1),
  requestId: z.uuid(),
  draft: reportCloudDraftSchema,
  payload: z.object({
    header: reportHeaderSchema,
    departure: z.object({ address, km: odometer, departedAt: instant }).strict(),
    return: z.object({ address, km: odometer, returnedAt: instant }).strict(),
    stops: z.array(reportStopSchema.refine(stop => Boolean(stop.address && stop.arrivedAt && stop.departedAt &&
      stop.arrivedKm !== null && stop.departedKm !== null))).max(100),
  }).strict(),
}).strict().refine(value =>
  value.draft.reportId === value.reportId && value.draft.version === value.expectedVersion &&
  value.draft.serviceDate === value.payload.header.serviceDate &&
  (value.reportId === null ? value.expectedVersion === 0 : value.expectedVersion > 0));
export const reportVehicleSubmitSchema = reportSubmitSchema.safeExtend({
  draft: reportVehicleCloudDraftSchema,
  vehicleId: z.uuid().nullable(),
  confirmNoOrders: z.boolean(),
}).refine(value => value.reportId !== null || value.vehicleId !== null);
export const reportSchema = z.object({
  id: z.uuid(), serviceDate: z.iso.date(), version: z.number().int().positive(),
  vehicleId: z.uuid().nullable().optional(),
  header: z.object(headerFields).strict().optional(),
  orderOptions: z.array(z.object({
    assignmentId: z.uuid(), label: z.string(), vehicleNumber: z.string().max(100),
  }).strict()).max(200).optional(),
  departedAt: instant, departureAddress: address, departureKm: odometer,
  returnedAt: instant.nullable(), returnAddress: address.nullable(), returnKm: odometer.nullable(),
  stops: z.array(reportStopSchema).max(100),
  rests: z.array(z.object({ startedAt: instant, endedAt: instant.nullable() }).strict()).max(100),
}).strict();
export type DailyReport = z.infer<typeof reportSchema>;
export const reportHistorySchema = z.array(z.object({
  id: z.uuid(), serviceDate: z.iso.date(), returnedAt: instant.nullable(),
}).strict());
export const reportTimeErrors: Record<string, string> = {
  PVS01: "訂単关联与運転士或服务日不一致，請重新選択关联訂単。",
  PVS02: "請填写本地域已登记且唯一的車両番号；关联日報保存后会同步訂単。",
  PDT01: "出勤点呼時間不能晚于出库時間，請检查日期和時間。",
  PDT02: "退勤点呼時間不能早于出库時間，請检查日期和時間。",
  PDT03: "退勤点呼時間不能早于归库時間，請检查日期和時間。",
  PDT04: "退勤点呼時間不能早于出勤点呼時間。",
};

export function formatManualClock(value: string): string {
  const trimmed = value.trim();
  return /^\d{4}$/.test(trimmed) ? `${trimmed.slice(0, 2)}:${trimmed.slice(2)}` : trimmed;
}

export function reportTimeOrderError(report: Pick<DailyReport, "header" | "departedAt" | "returnedAt">): string | null {
  const h = report.header;
  const start = h?.dutyStartDate && h.dutyStartTime
    ? Date.parse(`${h.dutyStartDate}T${h.dutyStartTime}:00+09:00`) : null;
  const end = h?.dutyEndDate && h.dutyEndTime
    ? Date.parse(`${h.dutyEndDate}T${h.dutyEndTime}:00+09:00`) : null;
  if (start !== null && start > Date.parse(report.departedAt)) return reportTimeErrors.PDT01;
  if (end !== null && end < Date.parse(report.departedAt)) return reportTimeErrors.PDT02;
  if (end !== null && report.returnedAt && end < Date.parse(report.returnedAt)) return reportTimeErrors.PDT03;
  if (start !== null && end !== null && end < start) return reportTimeErrors.PDT04;
  return null;
}
export const reportDefaultsSchema = z.object({
  serviceDate: z.iso.date(),
  driverName: z.string().max(100),
  orders: z.array(z.object({
    assignmentId: z.uuid(), orderName: z.string().optional(), time: z.string(),
    pickup: z.string(), destination: z.string(),
    vehicleNumber: z.string().max(100),
    depot: z.object({ name: z.string(), address }).strict().nullable(),
  }).strict()).max(200),
}).strict();
export const reportVehicleOptionsSchema = z.object({
  serviceDate: z.iso.date(),
  vehicles: z.array(z.object({
    id: z.uuid(), name: z.string(), plate: z.string(),
  }).strict()),
  hasOrders: z.boolean(),
}).strict();
export const reportDataSchema = z.object({
  vehicleLinking: z.boolean().optional(),
  reports: z.array(reportSchema).max(31),
  depot: z.object({ name: z.string(), address }).strict().nullable(),
  drafts: z.array(reportCloudDraftSchema).max(31).optional(),
}).strict();
const location = { useDefault: z.boolean(), address: z.string().trim().max(300), km: odometer };
const locationSchema = z.object(location).strict().refine(v => v.useDefault || v.address.length > 0);
export const reportCommandSchema = z.object({
  reportId: z.uuid().nullable(), expectedVersion: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1),
  requestId: z.uuid(),
  action: z.enum(["checkout", "add_stop", "remove_stop", "arrive", "depart", "edit_stop", "edit_stops", "return"]),
  payload: z.json(),
}).strict().superRefine((command, ctx) => {
  const stop = z.object({ stopId: z.uuid(), km: odometer }).strict();
  const schemas = {
    checkout: z.object({ ...location, departedAt: instant, header: reportHeaderShapeSchema.optional(),
      force: z.boolean().optional() }).strict().refine(v => v.useDefault || v.address.length > 0),
    return: locationSchema,
    add_stop: z.object({ address: z.string().trim().max(300), km: odometer.optional(),
      arrivedAt: instant.nullable().optional(), departedAt: instant.nullable().optional(),
    }).strict().refine(v => (!(v.arrivedAt || v.departedAt) || v.address.length > 0) && (!v.departedAt || Boolean(v.arrivedAt)) &&
      (!(v.arrivedAt || v.departedAt) || v.km !== undefined) &&
      (!v.arrivedAt || !v.departedAt || Date.parse(v.departedAt) >= Date.parse(v.arrivedAt))),
    arrive: stop, depart: stop,
    remove_stop: z.object({ stopId: z.uuid() }).strict(),
    edit_stop: reportStopSchema,
    edit_stops: z.object({ stops: z.array(reportStopSchema).max(100),
      departure: z.object({ address, km: odometer, departedAt: instant }).strict().optional(),
      return: z.object({ address, km: odometer, returnedAt: instant }).strict().optional(),
      header: reportHeaderShapeSchema.optional(), force: z.boolean().optional(),
    }).strict(),
  };
  if (!schemas[command.action].safeParse(command.payload).success ||
    (command.action === "checkout" ? command.reportId !== null || command.expectedVersion !== 0 :
      command.reportId === null || command.expectedVersion < 1)) {
    ctx.addIssue({ code: "custom", message: "Invalid report command." });
  }
});

export function isBlankReportStop(stop: DailyReport["stops"][number]): boolean {
  return !stop.address.trim() && stop.arrivedAt === null && stop.departedAt === null &&
    stop.arrivedKm === null && stop.departedKm === null && (stop.plannedKm ?? null) === null;
}

export function reportOnDate(report: DailyReport, serviceDate: string): DailyReport {
  z.iso.date().parse(serviceDate);
  const days = (Date.parse(serviceDate) - Date.parse(report.serviceDate)) / 86400000;
  if (!days) return report;
  const shift = (value: string | null) => {
    if (!value) return null;
    const shifted = new Date(Date.parse(value) + days * 86400000).toISOString();
    const fraction = value.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/)?.[1];
    return fraction ? shifted.replace(/\.\d+Z$/, `.${fraction}Z`) : shifted;
  };
  return { ...report, serviceDate, departedAt: shift(report.departedAt)!, returnedAt: shift(report.returnedAt),
    stops: report.stops.map(stop => ({ ...stop, arrivedAt: shift(stop.arrivedAt), departedAt: shift(stop.departedAt) })),
    rests: report.rests.map(rest => ({ startedAt: shift(rest.startedAt)!, endedAt: shift(rest.endedAt) })) };
}

export function stopTime(value: string, previous: string, original: string | null = null, force = false): string | null {
  if (!value) return force ? original : null;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) || !Number.isFinite(Date.parse(previous))) {
    if (force) return original;
    throw new Error("請填写有效時間（HH:mm）。");
  }
  if (force) {
    if (original && value === toJapanInput(original).slice(11, 16)) return original;
    return fromJapanInput(`${toJapanInput(previous).slice(0, 10)}T${value}`);
  }
  if (original && value === toJapanInput(original).slice(11, 16) && Date.parse(original) >= Date.parse(previous))
    return original;
  let time = Date.parse(fromJapanInput(`${toJapanInput(previous).slice(0, 10)}T${value}`)!);
  if (Math.floor(time / 60000) < Math.floor(Date.parse(previous) / 60000)) time += 86400000;
  return new Date(Math.max(time, Date.parse(previous))).toISOString();
}

function formOdometer(value: FormDataEntryValue | null): number | null {
  if (value === null || String(value).trim() === "") return null;
  const parsed = Number(value);
  return odometer.safeParse(parsed).success ? parsed : null;
}

function validManualClock(value: string): boolean {
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function departureFromForm(report: DailyReport, data: Pick<FormData, "get">, force = false) {
  const time = String(data.get("departedAt") ?? "");
  const address = String(data.get("address") ?? "").trim();
  const km = formOdometer(data.get("km"));
  if (!validManualClock(time)) {
    if (!force) throw new Error("請填写有效出库時間（HH:mm）。");
    return { address: address || report.departureAddress, km: km ?? report.departureKm, departedAt: report.departedAt };
  }
  return { address: address || (force ? report.departureAddress : ""), km: km ?? (force ? report.departureKm : NaN),
    departedAt: time === toJapanInput(report.departedAt).slice(11, 16) ? report.departedAt :
      fromJapanInput(`${toJapanInput(report.departedAt).slice(0, 10)}T${time}`)! };
}

export function returnFromForm(report: DailyReport, data: Pick<FormData, "get">, previous: string, force = false) {
  const address = String(data.get("address") ?? "").trim();
  const km = formOdometer(data.get("km"));
  const time = String(data.get("returnedAt") ?? "");
  if (force && (!address || address.length > 300 || km === null || !validManualClock(time))) {
    return report.returnedAt ? {
      address: report.returnAddress!, km: report.returnKm!, returnedAt: report.returnedAt,
    } : undefined;
  }
  if (!time && km === null && (!address || address === report.returnAddress)) {
    if (report.returnedAt) throw new Error("已归库時間不能清空，請填写归库信息。");
    return undefined;
  }
  if (!address || km === null || !time) throw new Error("請同時填写終了地点、公里数和時間；尚未归库時可全部留空。");
  return { address, km, returnedAt: stopTime(time, previous, report.returnedAt, force)! };
}

export function stopFromForm(stop: DailyReport["stops"][number], data: Pick<FormData, "get">, previous: string, force = false) {
  const arrivedInput = String(data.get("arrivedAt") ?? "");
  const departedInput = String(data.get("departedAt") ?? "");
  const addressInput = String(data.get("address") ?? "").trim();
  const kmInput = formOdometer(data.get("km"));
  if (force) {
    const address = addressInput && addressInput.length <= 300 ? addressInput : stop.address;
    const arrivedValid = validManualClock(arrivedInput) && kmInput !== null && Boolean(address);
    const arrivedAt = arrivedValid ? stopTime(arrivedInput, previous, stop.arrivedAt, true) : stop.arrivedAt;
    const arrivedKm = arrivedValid ? kmInput : stop.arrivedKm;
    const departedValid = validManualClock(departedInput) && kmInput !== null && Boolean(address) && Boolean(arrivedAt);
    const departedAt = departedValid
      ? stopTime(departedInput, previous, stop.departedAt, true) : stop.departedAt;
    const departedKm = departedValid ? kmInput : stop.departedKm;
    const plannedKm = !arrivedAt && kmInput !== null ? kmInput : stop.plannedKm ?? null;
    return { id: stop.id, address, ...(stop.plannedKm !== undefined || !arrivedAt ? { plannedKm } : {}),
      arrivedAt, departedAt, arrivedKm, departedKm };
  }
  const arrivedAt = stopTime(arrivedInput, previous, stop.arrivedAt, force);
  const departedAt = stopTime(departedInput, force ? previous : arrivedAt ?? previous, stop.departedAt, force);
  const km = data.get("km") === "" ? null : Number(data.get("km"));
  const unchangedKm = km === (stop.departedKm ?? stop.arrivedKm ?? stop.plannedKm ?? null);
  return { id: stop.id, address: String(data.get("address")),
    ...(stop.plannedKm !== undefined || !arrivedAt ? { plannedKm: km } : {}),
    arrivedAt, departedAt,
    arrivedKm: arrivedAt ? unchangedKm && stop.arrivedAt ? stop.arrivedKm : km : null,
    departedKm: departedAt ? unchangedKm && stop.departedAt ? stop.departedKm : km : null };
}

export function reportTotals(report: DailyReport, now = Date.now()) {
  const end = report.returnedAt ? Date.parse(report.returnedAt) : now;
  const elapsedMs = Math.max(0, end - Date.parse(report.departedAt));
  const restMs = report.stops.reduce((sum, stop) => !stop.arrivedAt ? sum :
    sum + Math.max(0, Math.min(end, stop.departedAt ? Date.parse(stop.departedAt) : end) -
      Date.parse(stop.arrivedAt)), 0);
  return { elapsedMs, restMs, distance: report.returnKm === null ? null :
    Math.round((report.returnKm - report.departureKm) * 10) / 10 };
}
export function durationLabel(ms: number) {
  const minutes = Math.floor(ms / 60000);
  return `${Math.floor(minutes / 60)}小時${minutes % 60}分`;
}
export function defaultDutyEndDate(date: string, start: string, end: string) {
  return start && end && end < start
    ? new Date(Date.parse(`${date}T00:00:00Z`) + 86400000).toISOString().slice(0, 10) : date;
}
export function dutyDuration(report: DailyReport): number | null {
  const h = report.header;
  if (!h?.dutyStartDate || !h.dutyEndDate || !h.dutyStartTime || !h.dutyEndTime) return null;
  const start = Date.parse(`${h.dutyStartDate}T${h.dutyStartTime}+09:00`);
  const end = Date.parse(`${h.dutyEndDate}T${h.dutyEndTime}+09:00`);
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
}
export function reportTime(value: string) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(value));
}
export function toJapanInput(value: string | null) {
  return value ? reportTime(value).replace(" ", "T") : "";
}
export function fromJapanInput(value: string) {
  return value ? new Date(`${value}+09:00`).toISOString() : null;
}
