import { z } from "zod";

export const orderAdvanceExportSchema = z.object({
  orderName: z.string(), orderSource: z.string(), startDate: z.iso.date(), endDate: z.iso.date(),
  pickup: z.string(), destination: z.string(), pendingCount: z.number().int().nonnegative(),
  items: z.array(z.object({
    date: z.iso.date(), driver: z.string(), vehicle: z.string(), vehiclePlate: z.string(),
    category: z.enum(["company", "trip"]), detail: z.string(),
    amount: z.number().int().positive().max(99999999999999), legacyAutoApproved: z.boolean(),
    legacyUnverified: z.boolean().optional(),
  }).strict()),
}).strict();
export type OrderAdvanceExport = z.infer<typeof orderAdvanceExportSchema>;
