import { z } from "zod";
import { jsonResponse } from "@/lib/api-response";
import { canAccessCompanyOrder, getAuthenticatedProfile } from "@/lib/supabase/authorization";
import { isDriverPwaEnabled, isDriverPwaTestMode } from "@/lib/driver/test-runtime";
import { isDriverActionOrigin } from "@/lib/driver/assignment-action";
import { advanceEditSchema, advanceReconcileSchema, advanceStateSchema, orderAdvanceSchema, orderReceiptQuerySchema,
  orderReceiptSchema, pendingAdvanceSwitchSchema } from "@/lib/driver/order-receipts";
import { financeClaimSchema } from "@/lib/driver/finance";

export async function GET(request: Request) {
  try {
    if (!isDriverPwaEnabled()) return jsonResponse({ enabled: false, receipts: [] });
    const { supabase, profile } = await getAuthenticatedProfile();
    if (!profile) return jsonResponse({ error: "需要后台账号。" }, { status: 403 });
    const params = new URL(request.url).searchParams;
    const parsed = orderReceiptQuerySchema.safeParse(Object.fromEntries(params));
    if (!parsed.success || [...params.keys()].some(key => params.getAll(key).length !== 1))
      return jsonResponse({ error: "訂単或日期无效。" }, { status: 400 });
    if (!await canAccessCompanyOrder(supabase, profile, parsed.data.orderId))
      return jsonResponse({ error: "无权查看该订单。" }, { status: 403 });
    const { data, error } = await supabase.rpc("staff_order_receipts", {
      target_order: parsed.data.orderId, target_date: parsed.data.date,
    });
    if (error) {
      console.error("Order receipts read rejected.", { code: error.code });
      return jsonResponse({ error: "无法读取该訂単已批准的小票。" }, { status: error.code === "42501" ? 403 : 503 });
    }
    const rows = z.array(orderReceiptSchema).parse(data);
    const receipts = [];
    for (const bucket of ["driver-finance-receipts", "driver-fuel-receipts"] as const) {
      const items = rows.filter(row => row.bucket === bucket);
      if (!items.length) continue;
      const paths = [...new Set(items.map(item => item.path))];
      const signed = await supabase.storage.from(bucket).createSignedUrls(paths, 300);
      if (signed.error || !signed.data) throw new Error("Receipt signing failed.");
      const urls = new Map(signed.data.map(item => [item.path, item]));
      for (const item of items) {
        const signedItem = urls.get(item.path);
        if (!signedItem || signedItem.error || !signedItem.signedUrl) throw new Error("Receipt unavailable.");
        receipts.push({ ...item, url: z.url().parse(signedItem.signedUrl) });
      }
    }
    const advances = await supabase.rpc("staff_order_advances", {
      target_order: parsed.data.orderId, target_date: parsed.data.date,
    });
    if (advances.error) throw advances.error;
    const state = await supabase.rpc("staff_order_advance_state", {
      target_order: parsed.data.orderId, target_date: parsed.data.date,
    });
    if (state.error) throw state.error;
    return jsonResponse({ enabled: true, receipts, advances: z.array(orderAdvanceSchema).parse(advances.data),
      state: advanceStateSchema.parse(state.data), canManageAdvances: profile.role === "admin" });
  } catch (error) {
    console.error("Order receipts read failed.", error instanceof Error ? error.name : "UnknownError");
    return jsonResponse({ error: "小票读取失败，請重试。" }, { status: 503 });
  }

}

export async function POST(request: Request) {
    try {
      if (!isDriverPwaEnabled()) return jsonResponse({ error: "功能未开放。" }, { status: 404 });
      const { supabase, profile } = await getAuthenticatedProfile();
      if (profile?.role !== "admin") return jsonResponse({ error: "需要后台管理员。" }, { status: 403 });
      if (!isDriverActionOrigin(request, process.env.NODE_ENV === "development" && isDriverPwaTestMode()))
        return jsonResponse({ error: "請求来源无效。" }, { status: 403 });
      if (request.headers.get("content-type")?.split(";")[0] !== "application/json")
        return jsonResponse({ error: "請使用JSON提交。" }, { status: 415 });
      const text = await request.text();
      if (text.length > 4096) return jsonResponse({ error: "請求过大。" }, { status: 413 });
      let body: unknown;
      try { body = JSON.parse(text); } catch { return jsonResponse({ error: "JSON无效。" }, { status: 400 }); }
      const parsed = z.union([advanceReconcileSchema, advanceEditSchema, pendingAdvanceSwitchSchema]).safeParse(body);
      if (!parsed.success) return jsonResponse({ error: "立替切换内容无效。" }, { status: 400 });
      const value = parsed.data;
      const action = value.action;
      if ("action" in value && value.action === "reconcile") {
        const result = await supabase.rpc("admin_mutate_order_advance", {
          target_order: value.orderId, target_date: value.date, action: value.operation, source: value.source,
          target_claim: value.claimId, target_item: value.expenseId, expected_version: value.expectedVersion,
          target_category: value.category, new_detail: value.detail, new_amount: value.amount,
          new_receipts: value.receipts, expected_state: value.expectedState,
        });
        if (result.error) {
          console.error("Advance reconciliation rejected.", { code: result.error.code });
          const conflict = ["40001", "40P01", "PT409", "23505"].includes(result.error.code);
          return jsonResponse({ error: conflict
            ? "立替明细或账目已变化，操作未完成。請刷新核对后重新确认。"
            : "立替操作未完成，請核对明细和票据后重试。" },
          { status: result.error.code === "42501" ? 403 : conflict ? 409 :
            result.error.code === "22023" ? 400 : 503 });
        }
        return jsonResponse(z.object({ saved: z.literal(true) }).strict().parse(result.data));
      }
      const result = value.action === "edit" ? await supabase.rpc("admin_edit_advance_item", {
        target_order: value.orderId, target_date: value.date, target_claim: value.claimId,
        expected_version: value.expectedVersion, target_expense: value.expenseId,
        new_detail: value.detail, new_amount: value.amount,
      }) : await supabase.rpc("admin_switch_pending_advance_item", {
        target_order: value.orderId, target_date: value.date, target_claim: value.claimId,
        expected_version: value.expectedVersion, target_expense: value.expenseId, target_category: value.category,
      });
      if (result.error) {
        console.error("Staff advance switch rejected.", { code: result.error.code });
        const conflict = result.error.code === "40001" || result.error.code === "PT409";
        const error = conflict && ["Booked advance changed", "Target booked advance changed"].includes(result.error.message)
          ? "立替明细与订单已入账金额不一致，操作未完成。請核对金额后再处理。"
          : action === "edit" ? "修改未完成：申報、订单或已入账金额已变化。請刷新核对。"
          : "切换未完成：申報或已入账金额已变化、目标类别待审核，或超出明细/金额限制。請刷新核对。";
        return jsonResponse({ error },
          { status: result.error.code === "42501" ? 403 : conflict ? 409 :
            result.error.code === "22023" ? 400 : 503 });
      }
      return jsonResponse(action === "edit" ? z.object({ updated: z.literal(true), claim: financeClaimSchema }).strict().parse(result.data) :
        z.object({ switched: z.literal(true) }).strict().parse(result.data));
    } catch (cause) {
      console.error("Staff advance switch failed.", cause);
      return jsonResponse({ error: "立替操作结果未能确认，請刷新核对，勿重复操作。" }, { status: 503 });
  }
}
