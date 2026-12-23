import { jsonResponse } from "@/lib/api-response";
import { canAccessCompanyOrder, getAuthenticatedProfile } from "@/lib/supabase/authorization";
import { orderDateRangePreviewSchema, orderDateRangeQuerySchema } from "@/lib/order-date-range";

export async function GET(request: Request) {
  try {
    const { supabase, profile } = await getAuthenticatedProfile();
    if (!profile)
      return jsonResponse({ error: "需要后台员工身份。" }, { status: 403 });
    const params = new URL(request.url).searchParams;
    const parsed = orderDateRangeQuerySchema.safeParse(Object.fromEntries(params));
    if (!parsed.success || [...params.keys()].some(key => params.getAll(key).length !== 1))
      return jsonResponse({ error: "订单或日期范围无效。" }, { status: 400 });
    const { orderId, startDate, endDate } = parsed.data;
    if (!await canAccessCompanyOrder(supabase, profile, orderId))
      return jsonResponse({ error: "无权查看该订单。" }, { status: 403 });
    const { data, error } = await supabase.rpc("order_date_range_preview", {
      target_order: orderId, start_date: startDate, end_date: endDate,
    });
    if (error) {
      console.error("Order date range preview rejected.", { code: error.code });
      return jsonResponse({ error: "无法核对移出日期的关联记录，请稍后重试或联系管理员。" },
        { status: error.code === "42501" ? 403 : 503 });
    }
    return jsonResponse(orderDateRangePreviewSchema.parse(data));
  } catch (error) {
    console.error("Order date range preview failed.", error instanceof Error ? error.message : "UnknownError");
    return jsonResponse({ error: "日期范围检查失败，本次未保存，请重试。" }, { status: 503 });
  }
}
