import { z } from "zod";
import { jsonResponse } from "@/lib/api-response";
import { isDriverPwaEnabled } from "@/lib/driver/test-runtime";
import { noOrderAdvanceSummaryRowSchema } from "@/lib/driver/no-order-advances";
import { getAuthenticatedProfile } from "@/lib/supabase/authorization";
import { canViewAllRegions } from "@/lib/account-access";

export async function GET(request: Request) {
  try {
    if (!isDriverPwaEnabled()) return jsonResponse({ error: "功能未开放。" }, { status: 404 });
    const { supabase, profile } = await getAuthenticatedProfile();
    if (!profile) return jsonResponse({ error: "请先登录。" }, { status: 401 });
    const params = new URL(request.url).searchParams;
    const query = z.object({
      month: z.string().regex(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/),
      region: z.uuid().optional(),
    }).strict().safeParse(Object.fromEntries(params));
    if (!query.success || [...params.keys()].some(key => params.getAll(key).length !== 1)) {
      return jsonResponse({ error: "月份或地域无效。" }, { status: 400 });
    }
    const targetRegion = query.data.region ?? (canViewAllRegions(profile.role) ? null : profile.regionId);
    if (!canViewAllRegions(profile.role) && targetRegion !== profile.regionId) {
      return jsonResponse({ error: "无权读取其他地域的统计。" }, { status: 403 });
    }
    const { data, error } = await supabase.rpc("staff_no_order_advance_summary", {
      target_month: query.data.month,
      target_region: targetRegion,
    });
    if (error) {
      console.error("No-order advance summary rejected.", { code: error.code });
      return jsonResponse({ error: "无订单立替统计读取失败，请重试。" }, { status: 503 });
    }
    return jsonResponse(z.array(noOrderAdvanceSummaryRowSchema).parse(data));
  } catch (error) {
    console.error("No-order advance summary failed.", error);
    return jsonResponse({ error: "无法读取无订单立替统计。" }, { status: 500 });
  }
}
