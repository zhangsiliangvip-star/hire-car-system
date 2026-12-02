import { jsonResponse } from "@/lib/api-response";
import { requireDriver } from "@/lib/driver/authorization";
import { isDriverActionOrigin } from "@/lib/driver/assignment-action";
import { isDriverPwaTestMode } from "@/lib/driver/test-runtime";
import { fuelClaimSchema, fuelSubmissionSchema } from "@/lib/driver/fuel";

export async function POST(request: Request) {
  try {
    const identity = await requireDriver();
    if (identity.response) return identity.response;
    if (!isDriverActionOrigin(request, process.env.NODE_ENV === "development" && isDriverPwaTestMode()))
      return jsonResponse({ error: "請求来源无效。" }, { status: 403 });
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json")
      return jsonResponse({ error: "請使用JSON提交。" }, { status: 415 });
    const text = await request.text();
    if (text.length > 4096) return jsonResponse({ error: "請求过大。" }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return jsonResponse({ error: "JSON无效。" }, { status: 400 }); }
    const parsed = fuelSubmissionSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ error: "請检查日期、关联訂単和燃油費，至少上传一张油票。" }, { status: 400 });
    const { date, assignmentId, fuelId, expectedVersion, requestId, amount, receipts } = parsed.data;
    const { data, error } = await identity.supabase.rpc("submit_driver_fuel_item", {
      target_date: date, expected_version: expectedVersion, target_request: requestId, amount, receipts,
      target_assignment: assignmentId, target_fuel: fuelId,
    });
    if (error) {
      const conflict = ["40001", "PT409"].includes(error.code);
      if (conflict) console.warn("Driver daily fuel conflict.", { code: error.code, reason: error.message });
      else console.error("Driver daily fuel rejected.", { code: error.code });
      const conflictMessages: Record<string, string> = {
        "Fuel account needs staff reconciliation": "此訂単的燃油账目需要管理员核对，本次未入账。請联系管理员处理，勿重复录入。",
        "Fuel account changed; contact staff": "此訂単的燃油账目已变化，本次未入账。請联系管理员核对，勿重复录入。",
        "Fuel correction deadline passed; contact staff": "已超过日本时间提交当日的修改期限，本次未修改。請联系管理员。",
        "Receipt already used; check existing fuel records": "这张油票已用于其他燃油費，請核对已提交明細，避免重复录入。",
      };
      return jsonResponse({ error: conflict
        ? conflictMessages[error.message] || "燃油費申報已变化或需要核对；本次未入账，請刷新并联系管理员。"
        : "燃油費申報未确认：請核对当天行程、油票及申報状態，刷新后重试。" },
        { status: conflict ? 409 : error.code === "42501" ? 403 : error.code === "22023" ? 422 : 503 });
    }
    return jsonResponse({ claim: fuelClaimSchema.parse(data) });
  } catch (error) {
    console.error("Driver daily fuel failed.", error);
    return jsonResponse({ error: "燃油費申報失败，請刷新核对。" }, { status: 500 });
  }
}
