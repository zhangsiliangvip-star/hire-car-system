import { z } from "zod";
import { jsonResponse } from "@/lib/api-response";
import { requireDriver } from "@/lib/driver/authorization";
import { isDriverActionOrigin } from "@/lib/driver/assignment-action";
import { isDriverPwaTestMode } from "@/lib/driver/test-runtime";
import { reportVehicleCloudDraftSchema } from "@/lib/driver/report-draft";

const saveSchema = z.object({
  draft: reportVehicleCloudDraftSchema,
  expected: reportVehicleCloudDraftSchema.nullable(),
}).strict().refine(value => !value.expected || value.expected.draftId === value.draft.draftId);
const deleteSchema = z.object({ expected: reportVehicleCloudDraftSchema }).strict();

export async function GET(request: Request) {
  try {
    const identity = await requireDriver();
    if (identity.response) return identity.response;
    if (new URL(request.url).search) return jsonResponse({ error: "不支持该查询参数。" }, { status: 400 });
    const { data, error } = await identity.supabase.rpc("driver_report_vehicle_drafts");
    if (error) {
      console.error("Driver vehicle drafts read rejected.", { code: error.code });
      return jsonResponse({ error: "无法读取线上草稿，請重试。" }, { status: 503 });
    }
    return jsonResponse({ drafts: z.array(reportVehicleCloudDraftSchema).parse(data) });
  } catch (error) {
    console.error("Driver vehicle drafts read failed.", error);
    return jsonResponse({ error: "无法读取线上草稿，請重试。" }, { status: 500 });
  }
}

async function write(request: Request, deleting: boolean) {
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
    if (deleting) {
      const parsed = deleteSchema.safeParse(body);
      if (!parsed.success) return jsonResponse({ error: "日报草稿内容无效。" }, { status: 400 });
      const { error } = await identity.supabase.rpc("driver_report_vehicle_draft_delete", {
        target_draft: parsed.data.expected.draftId, expected_draft: parsed.data.expected,
      });
      if (error) {
        console.error("Driver vehicle draft deletion rejected.", { code: error.code });
        return jsonResponse({ error: error.code === "40001" ? "线上草稿已变化，請刷新核对。" :
          "无法删除线上草稿，請重试。" }, { status: error.code === "40001" ? 409 : error.code === "42501" ? 403 : 503 });
      }
      return jsonResponse({ ok: true });
    }
    const parsed = saveSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ error: "日报草稿内容无效。" }, { status: 400 });
    const { draft, expected } = parsed.data;
    const { data, error } = await identity.supabase.rpc("driver_report_vehicle_draft_save", {
      target_draft: draft.draftId, target_service_date: draft.serviceDate, target_report: draft.reportId,
      target_version: draft.version, target_assignment: draft.assignment, target_fields: draft.fields,
      target_stop_ids: draft.stopIds, expected_draft: expected,
    });
    if (error) {
      console.error("Driver vehicle draft save rejected.", { code: error.code });
      const status = error.code === "42501" ? 403 : error.code === "40001" ? 409 :
        ["22023", "22P02", "23514"].includes(error.code ?? "") ? 422 : 503;
      return jsonResponse({ error: status === 409 ? "日报或线上草稿已变化，請刷新核对；本机内容仍然保留。" :
        "日报草稿保存失败，請重试。" }, { status });
    }
    return jsonResponse({ draft: reportVehicleCloudDraftSchema.parse(data) });
  } catch (error) {
    console.error("Driver vehicle draft write failed.", error);
    return jsonResponse({ error: "无法操作线上草稿，請重试。" }, { status: 500 });
  }
}

export async function POST(request: Request) { return write(request, false); }
export async function DELETE(request: Request) { return write(request, true); }
