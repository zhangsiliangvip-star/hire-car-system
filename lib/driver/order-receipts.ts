import { z } from "zod";

export const orderReceiptQuerySchema = z.object({ orderId: z.uuid(), date: z.iso.date() }).strict();
export const orderReceiptSchema = z.object({
  bucket: z.enum(["driver-finance-receipts", "driver-fuel-receipts"]),
  path: z.string().min(1).max(300),
  category: z.enum(["company", "trip", "fuel"]),
  detail: z.string().max(200),
}).strict();
export const orderAdvanceSchema = z.object({
  claimId: z.uuid(), category: z.enum(["company", "trip"]),
  version: z.number().int().positive(), amount: z.number().int().min(0).max(99999999999999),
  detail: z.string(), legacyUnverified: z.boolean().optional(), manual: z.boolean().optional(),
  expenses: z.array(z.object({
    id: z.uuid(), type: z.enum(["company", "trip"]), detail: z.string(),
    amount: z.number().int().positive().max(99999999999999), receipts: z.array(z.string()),
  }).strict()).optional(),
}).strict();
export const advanceSwitchSchema = orderReceiptQuerySchema.extend({
  claimId: z.uuid(), expectedVersion: z.number().int().positive(), category: z.enum(["company", "trip"]),
  expenseId: z.uuid().optional(),
}).strict();
export const advanceDeleteSchema = orderReceiptQuerySchema.extend({
  claimId: z.uuid(), expectedVersion: z.number().int().positive(),
  expenseId: z.uuid(), action: z.literal("delete"),
}).strict();
export const advanceEditSchema = orderReceiptQuerySchema.extend({
  claimId: z.uuid(), expectedVersion: z.number().int().positive(),
  expenseId: z.uuid(), action: z.literal("edit"),
  detail: z.string().trim().min(1).max(200), amount: z.number().int().positive().max(99999999999999),
}).strict();
export const pendingAdvanceSwitchSchema = orderReceiptQuerySchema.extend({
  claimId: z.uuid(), expectedVersion: z.number().int().positive(), expenseId: z.uuid(),
  action: z.literal("pending-switch"), category: z.enum(["company", "trip"]),
}).strict();
const amountsSchema = z.object({
  company: z.number().int().nonnegative().safe(), trip: z.number().int().nonnegative().safe(),
}).strict();
export const advanceStateSchema = z.object({ booked: amountsSchema, totals: amountsSchema,
  manual: z.object({ company: z.boolean(), trip: z.boolean() }).strict() }).strict();
export const advanceReconcileSchema = orderReceiptQuerySchema.extend({
  action: z.literal("reconcile"), operation: z.enum(["add", "edit", "delete", "switch"]),
  source: z.enum(["manual", "driver"]), claimId: z.uuid().nullable(), expenseId: z.uuid(),
  expectedVersion: z.number().int().positive().nullable(), category: z.enum(["company", "trip"]).nullable(),
  detail: z.string().trim().min(1).max(200).nullable(),
  amount: z.number().int().positive().max(99999999999999).nullable(),
  receipts: z.array(z.string().max(300)).max(5), expectedState: advanceStateSchema,
}).strict().refine(value =>
  (value.operation === "add" ? value.source === "manual" && value.expectedVersion === null :
    value.expectedVersion !== null && (value.source === "manual" || value.claimId !== null)) &&
  (value.operation === "add" || value.operation === "switch" ? value.category !== null : value.category === null) &&
  (value.operation === "add" || value.operation === "edit" ? value.detail !== null && value.amount !== null :
    value.detail === null && value.amount === null) &&
  (value.operation === "add" || value.receipts.length === 0));
export const orderReceiptDataSchema = z.object({
  enabled: z.boolean(),
  receipts: z.array(orderReceiptSchema.extend({ url: z.url() }).strict()),
  advances: z.array(orderAdvanceSchema).optional(),
  canManageAdvances: z.boolean().optional(),
  state: advanceStateSchema.optional(),
}).strict();
export const orderReceiptLabels = { company: "社報立替", trip: "旅報立替", fuel: "燃油費" };
