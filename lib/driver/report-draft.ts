import { z } from "zod";

const prefix = "driver-report-draft:";
export const reportCloudDraftSchema = z.object({
  reportId: z.uuid().nullable(),
  version: z.number().int().nonnegative(),
  serviceDate: z.iso.date(),
  assignment: z.string().max(100),
  fields: z.record(z.string().max(150), z.string().max(400))
    .refine(fields => Object.keys(fields).length <= 800),
  stopIds: z.array(z.uuid()).max(100),
}).strict();
export type ReportCloudDraft = z.infer<typeof reportCloudDraftSchema>;

export const reportVehicleCloudDraftSchema = reportCloudDraftSchema.extend({
  draftId: z.uuid(), legacyBase: reportCloudDraftSchema.optional(),
});
export type ReportVehicleCloudDraft = z.infer<typeof reportVehicleCloudDraftSchema>;

export const reportDraftSchema = reportCloudDraftSchema.omit({ stopIds: true }).extend({
  starting: z.boolean(),
  draftId: z.uuid().optional(),
  stopIds: z.array(z.uuid()).max(100).optional(),
  cloudBase: z.union([reportCloudDraftSchema, reportVehicleCloudDraftSchema]).nullable().optional(),
}).strict();
export type ReportDraft = z.infer<typeof reportDraftSchema>;

function draftKey(userId: string, draftId?: string): string {
  return draftId === undefined ? `${prefix}${userId}` : `${prefix}${userId}:${z.uuid().parse(draftId)}`;
}

export function readReportDraft(storage: Storage, userId: string, draftId?: string): ReportDraft | null {
  const raw = storage.getItem(draftKey(userId, draftId));
  return raw === null ? null : reportDraftSchema.parse(JSON.parse(raw));
}

export function writeReportDraft(storage: Storage, userId: string, draft: ReportDraft | null, draftId?: string) {
  const key = draftKey(userId, draftId);
  if (draft) storage.setItem(key, JSON.stringify(reportDraftSchema.parse(draft)));
  else storage.removeItem(key);
}

export function readReportDrafts(storage: Storage, userId: string): { id: string | null; draft: ReportDraft }[] {
  const legacyKey = draftKey(userId);
  const multiplePrefix = `${legacyKey}:`;
  const drafts: { id: string | null; draft: ReportDraft }[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key !== legacyKey && !key?.startsWith(multiplePrefix)) continue;
    const id = key === legacyKey ? null : z.uuid().parse(key.slice(multiplePrefix.length));
    const raw = storage.getItem(key);
    if (raw === null) throw new Error("Report draft disappeared while reading.");
    drafts.push({ id, draft: reportDraftSchema.parse(JSON.parse(raw)) });
  }
  return drafts;
}

export function migrateLegacyReportDraft(storage: Storage, userId: string, draftId: string): ReportDraft | null {
  const legacyKey = draftKey(userId);
  const targetKey = draftKey(userId, draftId);
  const raw = storage.getItem(legacyKey);
  if (raw === null) return null;
  const draft = reportDraftSchema.parse(JSON.parse(raw));
  if (storage.getItem(targetKey) !== null) throw new Error("Report draft already exists.");
  storage.setItem(targetKey, raw);
  storage.removeItem(legacyKey);
  return draft;
}

function sameCloudDraft(a: ReportCloudDraft, b: ReportCloudDraft): boolean {
  const keys = Object.keys(a.fields);
  return a.reportId === b.reportId && a.version === b.version && a.serviceDate === b.serviceDate &&
    a.assignment === b.assignment && keys.length === Object.keys(b.fields).length &&
    keys.every(key => a.fields[key] === b.fields[key]) &&
    a.stopIds.length === b.stopIds.length && a.stopIds.every((id, index) => id === b.stopIds[index]);
}

export function sameVehicleCloudDraft(a: ReportVehicleCloudDraft, b: ReportVehicleCloudDraft): boolean {
  return a.draftId === b.draftId && sameCloudDraft(a, b) &&
    (a.legacyBase && b.legacyBase ? sameCloudDraft(a.legacyBase, b.legacyBase) : a.legacyBase === b.legacyBase);
}

export function migrateLegacyReportDraftForVehicles(
  storage: Storage, userId: string, cloudDrafts: ReportVehicleCloudDraft[], newId: () => string,
): ReportDraft | null {
  const legacy = readReportDraft(storage, userId);
  if (!legacy) return null;
  const base = legacy.cloudBase === undefined
    ? reportCloudDraftSchema.parse({ reportId: legacy.reportId, version: legacy.version,
      serviceDate: legacy.serviceDate, assignment: legacy.assignment, fields: legacy.fields, stopIds: legacy.stopIds ?? [] })
    : legacy.cloudBase;
  const matching = base && cloudDrafts.find(cloud => cloud.legacyBase && sameCloudDraft(base, cloud.legacyBase) &&
    readReportDraft(storage, userId, cloud.draftId) === null);
  const draftId = matching?.draftId ?? z.uuid().parse(newId());
  migrateLegacyReportDraft(storage, userId, draftId);
  const updated: ReportDraft = {
    ...legacy, draftId,
    version: matching && legacy.reportId === matching.reportId && legacy.version === matching.legacyBase?.version
      ? matching.version : legacy.version,
    cloudBase: matching ?? null,
  };
  writeReportDraft(storage, userId, updated, draftId);
  return updated;
}

export function clearReportDrafts(storage: Storage) {
  for (let index = storage.length - 1; index >= 0; index--) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) storage.removeItem(key);
  }
}

export function captureReportFields(...roots: (ParentNode | null)[]): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const root of roots) {
    root?.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input[name], select[name]").forEach(input => {
      if (input.form?.id) fields[`${input.form.id}/${input.name}`] = input.value;
    });
  }
  return fields;
}
