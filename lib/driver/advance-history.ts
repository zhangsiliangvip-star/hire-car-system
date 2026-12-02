import { z } from "zod";

const historySnapshotSchema = z.object({
  version: z.number().int().positive(),
  status: z.enum(["pending", "approved", "rejected", "deleted"]),
  category: z.enum(["company", "trip"]),
  note: z.string(),
  items: z.array(z.object({
    id: z.uuid(), detail: z.string(), amount: z.number(), receiptCount: z.number().int().nonnegative(),
  }).strict()),
}).strict();

export const advanceHistorySchema = z.object({
  rows: z.array(z.object({
    id: z.uuid(), occurredAt: z.iso.datetime({ offset: true }), actor: z.string(),
    actorHistorical: z.boolean(), orderId: z.uuid(), orderName: z.string(), date: z.iso.date(),
    driver: z.string(), beforeKnown: z.boolean(),
    before: historySnapshotSchema.nullable(), after: historySnapshotSchema,
  }).strict()),
  hasNext: z.boolean(), page: z.number().int().positive(),
}).strict();
export type AdvanceHistory = z.infer<typeof advanceHistorySchema>;
