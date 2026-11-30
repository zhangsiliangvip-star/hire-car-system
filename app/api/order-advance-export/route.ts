import { z } from "zod";
import { jsonResponse } from "@/lib/api-response";
import { getAuthenticatedProfile } from "@/lib/supabase/authorization";
import { isDriverPwaEnabled } from "@/lib/driver/test-runtime";
import { orderAdvanceExportSchema } from "@/lib/driver/order-advance-export";

export async function GET(request: Request) {
  try {
    if (!isDriverPwaEnabled()) return jsonResponse({ error: "功能未开放。" }, { status: 404 });
    const { supabase, profile } = await getAuthenticatedProfile();
    if (!profile) return jsonResponse({ error: "需要后台账号。" }, { status: 403 });
    const params = new URL(request.url).searchParams;
    const id = z.uuid().safeParse(params.get("orderId"));
    if (!id.success || params.getAll("orderId").length !== 1 || [...params.keys()].some(key => key !== "orderId"))
      return jsonResponse({ error: "訂単无效。" }, { status: 400 });
    const { data, error } = await supabase.rpc("staff_order_advance_export", { target_order: id.data });
    if (error) {
      console.error("Order advance export rejected.", { code: error.code });
      return jsonResponse({ error: "无法读取訂単立替明细。" }, { status: error.code === "42501" ? 403 : 503 });
    }
    return jsonResponse(orderAdvanceExportSchema.parse(data));
  } catch (cause) {
    console.error("Order advance export failed.", cause instanceof Error ? cause.name : "UnknownError");
    return jsonResponse({ error: "无法读取訂単立替明细，請重试。" }, { status: 503 });
  }
}
