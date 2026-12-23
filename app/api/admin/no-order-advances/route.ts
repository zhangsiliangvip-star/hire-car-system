import { z } from "zod";
import { jsonResponse } from "@/lib/api-response";
import { isDriverActionOrigin } from "@/lib/driver/assignment-action";
import { isDriverPwaEnabled, isDriverPwaTestMode } from "@/lib/driver/test-runtime";
import {
  noOrderAdvanceAdminRowSchema,
  noOrderAdvanceAdminRowWithActorNamesSchema,
  noOrderAdvanceCancelSchema,
  noOrderAdvanceClaimSchema,
  noOrderAdvanceReviewSchema,
} from "@/lib/driver/no-order-advances";
import { getAuthenticatedProfile } from "@/lib/supabase/authorization";

const querySchema = z.object({
  month: z.string().regex(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/),
  region: z.uuid().optional(),
  date: z.iso.date().optional(),
  driver: z.uuid().optional(),
  vehicle: z.uuid().optional(),
  status: z.enum(["pending", "approved", "rejected", "canceled"]).optional(),
  actorNames: z.literal("true").optional(),
}).strict();

export async function GET(request: Request) {
  try {
    if (!isDriverPwaEnabled()) return jsonResponse({ error: "功能未开放。" }, { status: 404 });
    const { supabase, profile } = await getAuthenticatedProfile();
    if (profile?.role !== "admin" && profile?.role !== "guest") return jsonResponse({ error: "仅管理员或访客可以查看无订单立替。" }, { status: 403 });
    const params = new URL(request.url).searchParams;
    const parsed = querySchema.safeParse(Object.fromEntries(params));
    if (!parsed.success || [...params.keys()].some(key => params.getAll(key).length !== 1)) {
      return jsonResponse({ error: "筛选条件无效。" }, { status: 400 });
    }
    if (parsed.data.date && parsed.data.date.slice(0, 7) !== parsed.data.month) {
      return jsonResponse({ error: "日期须在所选月份内。" }, { status: 400 });
    }
    const { data, error } = await supabase.rpc(parsed.data.actorNames
      ? "admin_driver_no_order_advances_v2" : "admin_driver_no_order_advances", {
      target_month: parsed.data.month,
      target_region: parsed.data.region ?? null,
      target_date: parsed.data.date ?? null,
      target_driver: parsed.data.driver ?? null,
      target_vehicle: parsed.data.vehicle ?? null,
      target_status: parsed.data.status ?? null,
    });
    if (error) throw error;
    return jsonResponse(z.array(parsed.data.actorNames
      ? noOrderAdvanceAdminRowWithActorNamesSchema : noOrderAdvanceAdminRowSchema).parse(data));
  } catch (error) {
    console.error("Admin no-order advance read failed.", error);
    return jsonResponse({ error: "无法读取无订单立替，请重试。" }, { status: 503 });
  }
}

export async function POST(request: Request) {
  try {
    if (!isDriverPwaEnabled()) return jsonResponse({ error: "功能未开放。" }, { status: 404 });
    const { supabase, profile } = await getAuthenticatedProfile();
    if (profile?.role !== "admin") return jsonResponse({ error: "需要后台管理员。" }, { status: 403 });
    if (!isDriverActionOrigin(request, process.env.NODE_ENV === "development" && isDriverPwaTestMode())) {
      return jsonResponse({ error: "请求来源无效。" }, { status: 403 });
    }
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
      return jsonResponse({ error: "请使用JSON提交。" }, { status: 415 });
    }
    const text = await request.text();
    if (text.length > 4096) return jsonResponse({ error: "请求过大。" }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return jsonResponse({ error: "JSON无效。" }, { status: 400 }); }
    if (!body || typeof body !== "object" || Array.isArray(body) || !("action" in body)) {
      return jsonResponse({ error: "审核操作无效。" }, { status: 400 });
    }
    const command = z.record(z.string(), z.unknown()).parse(body);
    if (command.action === "review") {
      const parsed = noOrderAdvanceReviewSchema.safeParse({
        id: command.id, expectedVersion: command.expectedVersion,
        decision: command.decision, note: command.note,
      });
      if (!parsed.success) return jsonResponse({ error: "审核无效；驳回时请填写原因。" }, { status: 400 });
      const { id, expectedVersion, decision, note } = parsed.data;
      const { data, error } = await supabase.rpc("review_driver_no_order_advance", {
        target_claim: id, expected_version: expectedVersion, decision, note,
      });
      if (error) {
        console.error("No-order advance review rejected.", { code: error.code });
        return jsonResponse({ error: "审核未完成，记录可能已被处理，请刷新核对。" },
          { status: error.code === "40001" ? 409 : error.code === "42501" ? 403 : 503 });
      }
      const claim = noOrderAdvanceClaimSchema.parse(data);
      if (claim.id !== id || claim.version !== expectedVersion + 1 || claim.status !== decision) {
        throw new Error("No-order advance review result does not match request");
      }
      return jsonResponse({ claim });
    }
    if (command.action === "cancel") {
      const parsed = noOrderAdvanceCancelSchema.safeParse({
        id: command.id, expectedVersion: command.expectedVersion, note: command.note,
      });
      if (!parsed.success) return jsonResponse({ error: "取消申报须填写原因。" }, { status: 400 });
      const { id, expectedVersion, note } = parsed.data;
      const { data, error } = await supabase.rpc("cancel_driver_no_order_advance", {
        target_claim: id, expected_version: expectedVersion, note,
      });
      if (error) {
        console.error("No-order advance cancellation rejected.", { code: error.code });
        return jsonResponse({ error: "取消未完成，记录可能已变化，请刷新核对。" },
          { status: error.code === "40001" ? 409 : error.code === "42501" ? 403 : 503 });
      }
      const claim = noOrderAdvanceClaimSchema.parse(data);
      if (claim.id !== id || claim.version !== expectedVersion + 1 || claim.status !== "canceled") {
        throw new Error("No-order advance cancellation result does not match request");
      }
      return jsonResponse({ claim });
    }
    return jsonResponse({ error: "审核操作无效。" }, { status: 400 });
  } catch (error) {
    console.error("Admin no-order advance mutation failed.", error);
    return jsonResponse({ error: "无订单立替操作失败，请刷新核对。" }, { status: 503 });
  }
}
