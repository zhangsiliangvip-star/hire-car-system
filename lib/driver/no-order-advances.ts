import { z } from "zod";

export const noOrderAdvanceStatusSchema = z.enum(["pending", "approved", "rejected", "canceled"]);
export const noOrderAdvanceReceiptPathSchema = z.string().regex(
  /^[0-9a-f-]{36}\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|webp)$/,
);

export const noOrderAdvanceItemSchema = z.object({
  id: z.uuid(),
  detail: z.string().trim().min(1).max(200),
  amount: z.number().int().positive().max(99999999999999),
  receipt: noOrderAdvanceReceiptPathSchema,
}).strict();

export const noOrderAdvanceClaimSchema = z.object({
  id: z.uuid(),
  driverId: z.uuid(),
  regionId: z.uuid(),
  vehicleId: z.uuid(),
  serviceDate: z.iso.date(),
  companyName: z.string().max(200),
  status: noOrderAdvanceStatusSchema,
  version: z.number().int().positive(),
  items: z.array(noOrderAdvanceItemSchema).min(1).max(50),
  submittedAt: z.iso.datetime({ offset: true }),
  reviewedAt: z.iso.datetime({ offset: true }).nullable(),
  reviewNote: z.string().max(500),
  canceledAt: z.iso.datetime({ offset: true }).nullable(),
  cancelNote: z.string().max(500),
}).strict();

export const noOrderAdvanceVehicleSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  plate: z.string(),
  status: z.enum(["运营中", "停运中"]),
}).strict();

export const driverNoOrderAdvanceDataSchema = z.object({
  vehicles: z.array(noOrderAdvanceVehicleSchema),
  claims: z.array(noOrderAdvanceClaimSchema),
}).strict();

export const noOrderAdvanceSummaryRowSchema = z.object({
  id: z.string().min(1),
  claimId: z.uuid(),
  regionId: z.uuid(),
  driverId: z.uuid(),
  driverName: z.string(),
  companyName: z.string(),
  vehicleId: z.uuid(),
  vehicleName: z.string(),
  vehiclePlate: z.string(),
  serviceDate: z.iso.date(),
  detail: z.string(),
  amount: z.number().int().positive().max(99999999999999),
}).strict();

const noOrderAdvanceEventSchema = z.object({
  occurredAt: z.iso.datetime({ offset: true }),
  actorId: z.uuid().nullable(),
  snapshot: z.record(z.string(), z.unknown()),
}).strict();

export const noOrderAdvanceAdminRowSchema = noOrderAdvanceClaimSchema.extend({
  driverName: z.string(),
  vehicleName: z.string(),
  vehiclePlate: z.string(),
  events: z.array(noOrderAdvanceEventSchema),
});

export const noOrderAdvanceAdminRowWithActorNamesSchema = noOrderAdvanceAdminRowSchema.extend({
  events: z.array(noOrderAdvanceEventSchema.extend({ actorName: z.string().min(1) })),
}).strict();

export const noOrderAdvanceSubmissionSchema = z.object({
  id: z.uuid(),
  serviceDate: z.iso.date(),
  vehicleId: z.uuid(),
  expectedVersion: z.number().int().nonnegative(),
  requestId: z.uuid(),
  items: z.array(noOrderAdvanceItemSchema).min(1).max(50),
}).strict().refine(value =>
  new Set(value.items.map(item => item.id)).size === value.items.length &&
  value.items.reduce((total, item) => total + item.amount, 0) <= 99999999999999 &&
  value.items.every(item => item.receipt.split("/")[2] === value.id &&
    item.receipt.split("/")[1] === value.serviceDate &&
    item.receipt.split("/")[3] === item.id));

export const noOrderAdvanceReviewSchema = z.object({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  decision: z.enum(["approved", "rejected"]),
  note: z.string().trim().max(500),
}).strict().refine(value => value.decision !== "rejected" || value.note.length > 0);

export const noOrderAdvanceCancelSchema = z.object({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  note: z.string().trim().min(1).max(500),
}).strict();

export type NoOrderAdvanceItem = z.infer<typeof noOrderAdvanceItemSchema>;
export type NoOrderAdvanceClaim = z.infer<typeof noOrderAdvanceClaimSchema>;
export type NoOrderAdvanceVehicle = z.infer<typeof noOrderAdvanceVehicleSchema>;
export type NoOrderAdvanceSummaryRow = z.infer<typeof noOrderAdvanceSummaryRowSchema>;
export type NoOrderAdvanceAdminRow = z.infer<typeof noOrderAdvanceAdminRowWithActorNamesSchema>;

export function includeApprovedNoOrderAdvancesInWages<T extends {
  date: string; base: number; bonus: number; overtime: number; advances: number;
}>(
  wages: T[],
  claims: NoOrderAdvanceClaim[],
  separate = false,
) {
  const advancesByDate = new Map<string, number>();
  for (const claim of claims) {
    if (claim.status !== "approved") continue;
    advancesByDate.set(claim.serviceDate,
      (advancesByDate.get(claim.serviceDate) ?? 0) +
        claim.items.reduce((total, item) => total + item.amount, 0));
  }
  const result: { date: string; base: number; bonus: number; overtime: number; advances: number;
    orderId?: string; orderName?: string }[] = wages.map(row => ({ ...row }));
  const firstWageByDate = new Map<string, number>();
  result.forEach((row, index) => {
    if (!firstWageByDate.has(row.date)) firstWageByDate.set(row.date, index);
  });
  for (const [serviceDate, amount] of advancesByDate) {
    const index = separate ? undefined : firstWageByDate.get(serviceDate);
    if (index === undefined) {
      result.push({ date: serviceDate, base: 0, bonus: 0, overtime: 0, advances: amount });
    } else {
      result[index].advances += amount;
    }
  }
  return result.sort((first, second) => first.date.localeCompare(second.date));
}
