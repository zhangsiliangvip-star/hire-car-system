import { jsonResponse } from "@/lib/api-response";
import { requireDriver } from "@/lib/driver/authorization";
import { isDriverActionOrigin } from "@/lib/driver/assignment-action";
import { reportSchema, reportSubmitSchema, reportTimeErrors } from "@/lib/driver/reports";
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
    try { body = JSON.parse(text); } catch {
      return jsonResponse({ error: "JSON格式无效。" }, { status: 400 });
    }
    const parsed = reportSubmitSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ error: "請补齐出库、经由地和归库信息。" }, { status: 400 });
    const { data, error } = await identity.supabase.rpc("driver_report_submit_complete", {
      target_report: parsed.data.reportId, expected_version: parsed.data.expectedVersion,
      target_request: parsed.data.requestId, target_draft_date: parsed.data.draft.serviceDate,
      expected_draft: parsed.data.draft, payload: parsed.data.payload,
    });
    if (error) {
      console.error("Driver report submission rejected.", { code: error.code });
      if (error.code && reportTimeErrors[error.code])
        return jsonResponse({ error: reportTimeErrors[error.code] }, { status: 422 });
      const status = error.code === "42501" ? 403 : error.code === "P0002" ? 404 :
        ["40001", "23505"].includes(error.code) ? 409 :
        ["22023", "22007", "22008", "22P02", "23514"].includes(error.code) ? 422 : 503;
      return jsonResponse({ error: status === 409 ? "日报或草稿已变化，请刷新核对后重试。" :
        status === 422 ? "提交失败，请检查时间顺序和公里数；草稿仍然保留。" :
          "日报提交未获确认，请重试或联系管理员。" }, { status });
    }
    return jsonResponse({ report: reportSchema.parse(data) });
  } catch (error) {
    console.error("Driver report submission failed.", error);
    return jsonResponse({ error: "日报提交未获确认，请重试或联系管理员。" }, { status: 500 });
  }
}
