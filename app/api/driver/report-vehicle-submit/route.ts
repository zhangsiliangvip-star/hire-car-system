import { jsonResponse } from "@/lib/api-response";
import { requireDriver } from "@/lib/driver/authorization";
import { isDriverActionOrigin } from "@/lib/driver/assignment-action";
import { reportSchema, reportTimeErrors, reportVehicleSubmitSchema } from "@/lib/driver/reports";
import { isDriverPwaTestMode } from "@/lib/driver/test-runtime";

export async function POST(request: Request) {
  try {
    const identity = await requireDriver();
    if (identity.response) return identity.response;
    if (new URL(request.url).search) return jsonResponse({ error: "不支持该查询参数。" }, { status: 400 });
    if (!isDriverActionOrigin(request, process.env.NODE_ENV === "development" && isDriverPwaTestMode()))
      return jsonResponse({ error: "請求来源无效。" }, { status: 403 });
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json")
      return jsonResponse({ error: "請使用JSON提交。" }, { status: 415 });
    const text = await request.text();
    if (text.length > 262144) return jsonResponse({ error: "請求过大。" }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return jsonResponse({ error: "JSON格式无效。" }, { status: 400 }); }
    const parsed = reportVehicleSubmitSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ error: "請选择车辆并补齐日报内容。" }, { status: 400 });
    const value = parsed.data;
    const { data, error } = await identity.supabase.rpc("driver_report_vehicle_submit", {
      target_report: value.reportId, expected_version: value.expectedVersion, target_request: value.requestId,
      target_draft: value.draft.draftId, target_vehicle: value.vehicleId, confirm_no_orders: value.confirmNoOrders,
      expected_draft: value.draft, payload: value.payload,
    });
    if (error) {
      console.error("Driver vehicle report submission rejected.", { code: error.code });
      if (error.code && reportTimeErrors[error.code])
        return jsonResponse({ error: reportTimeErrors[error.code] }, { status: 422 });
      if (error.code === "PVS05")
        return jsonResponse({ error: "当天没有有效订单，请确认后提交；草稿仍然保留。", needsOrderConfirmation: true }, { status: 409 });
      const status = error.code === "42501" ? 403 : error.code === "P0002" ? 404 :
        ["40001", "23505"].includes(error.code ?? "") ? 409 :
        ["PVS04", "22023", "22007", "22008", "22P02", "23514"].includes(error.code ?? "") ? 422 : 503;
      return jsonResponse({ error: error.code === "23505" ? "当天该车辆已有日报，请查看已有日报；草稿仍然保留。" :
        error.code === "PVS04" ? "请选择本地区运营中的车辆；历史车辆可保留原选择。" :
        status === 409 ? "日报或草稿已变化，请刷新核对；草稿仍然保留。" :
        status === 422 ? "提交失败，请检查时间顺序和公里数；草稿仍然保留。" :
          "日报提交未获确认，请重试或联系管理员。" }, { status });
    }
    return jsonResponse({ report: reportSchema.parse(data) });
  } catch (error) {
    console.error("Driver vehicle report submission failed.", error);
    return jsonResponse({ error: "日报提交未获确认，请重试或联系管理员。" }, { status: 500 });
  }
}
