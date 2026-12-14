import { z } from "zod";

const dateSchema = z.iso.date();
export const orderDateRangeQuerySchema = z.object({
  orderId: z.uuid(), startDate: dateSchema, endDate: dateSchema,
}).strict().refine(value => value.endDate >= value.startDate);
const status = z.enum(["pending", "approved", "rejected"]);
export const orderDateRangePreviewSchema = z.object({
  orderId: z.uuid(), startDate: dateSchema, endDate: dateSchema,
  token: z.string().regex(/^[a-f0-9]{32}$/),
  assignments: z.array(z.object({
    id: z.uuid(), date: dateSchema,
    status: z.enum(["assigned", "acknowledged", "en_route", "arrived", "in_service", "completed", "revoked"]),
    version: z.number().int().positive(),
  }).strict()),
  claims: z.array(z.object({
    id: z.uuid(), date: dateSchema, category: z.enum(["company", "trip", "overtime"]),
    status, version: z.number().int().positive(), hours: z.number(), amount: z.number(),
  }).strict()),
  fuels: z.array(z.object({
    id: z.uuid(), date: dateSchema, status, version: z.number().int().positive(), amount: z.number(),
  }).strict()),
  blockers: z.array(z.object({ date: dateSchema, reason: z.string() }).strict()),
}).strict();
export type OrderDateRangePreview = z.infer<typeof orderDateRangePreviewSchema>;

export async function confirmOrderDateRange(
  orderId: string, startDate: string, endDate: string, confirm: (message: string) => boolean,
) {
  const params = new URLSearchParams({ orderId, startDate, endDate });
  const response = await fetch(`/api/order-date-range?${params}`, { cache: "no-store" });
  const body: unknown = await response.json();
  if (!response.ok) {
    const error = z.object({ error: z.string() }).safeParse(body);
    throw new Error(error.success ? error.data.error : "无法确认日期关联记录，请重试。");
  }
  const preview = orderDateRangePreviewSchema.parse(body);
  if (preview.orderId !== orderId || preview.startDate !== startDate || preview.endDate !== endDate)
    throw new Error("日期检查结果不匹配，请重新保存以检查最新记录。");
  if (preview.blockers.length)
    throw new Error(`本次未保存。移出日期有已入账或需管理员处理的账目：\n${preview.blockers.map(item =>
      `${item.date}：${item.reason}`).join("\n")}\n请先处理相关账目；不能通过确认放弃已入账记录。`);
  const active = preview.assignments.filter(item => item.status !== "revoked");
  const statuses = { assigned: "已派单", acknowledged: "已确认", en_route: "已出发", arrived: "已到达",
    in_service: "服务中", completed: "已完成", revoked: "已撤销" };
  if (active.length && !confirm(`缩短后将撤销以下派单（包括已执行行程）：\n${active.map(item =>
    `${item.date}：${statuses[item.status]}`).join("\n")}\n原执行历史保留，移出日期不再属于订单，其订单日工资与明细将不再计入原订单。保留日期不平移。确认继续？`))
    return null;
  const pending = [
    ...preview.claims.filter(item => item.status === "pending").map(item =>
      `${item.date} ${item.category === "company" ? "社报立替" : item.category === "trip" ? "旅报立替" : "超时"}：${item.amount.toLocaleString("ja-JP")} JPY${item.category === "overtime" ? ` / ${item.hours} 小时` : ""}`),
    ...preview.fuels.filter(item => item.status === "pending").map(item => `${item.date} 燃油：${item.amount.toLocaleString("ja-JP")} JPY`),
  ];
  if (pending.length && !confirm(`额外确认：以下未入账申报将被取消，不再待审核：\n${pending.join("\n")}\n同时撤销移出日期的派单。原申报明细、小票及审核历史全部保留，不入账、不永久删除。确认取消这些申报并缩短日期？`))
    return null;
  return { orderId, token: preview.token };
}
