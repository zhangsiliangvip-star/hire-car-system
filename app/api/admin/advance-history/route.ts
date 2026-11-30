import { z } from "zod";
import { jsonResponse } from "@/lib/api-response";
import { getAuthenticatedProfile } from "@/lib/supabase/authorization";
import { advanceHistorySchema } from "@/lib/driver/advance-history";
import { isDriverPwaEnabled } from "@/lib/driver/test-runtime";

const querySchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  region: z.uuid().optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
}).strict();

export async function GET(request: Request) {
  try {
    if (!isDriverPwaEnabled()) return jsonResponse({ error: "功能未开放。" }, { status: 404 });
    const { supabase, profile } = await getAuthenticatedProfile();
    if (!profile) return jsonResponse({ error: "請先登录。" }, { status: 401 });
    if (profile.role !== "admin") return jsonResponse({ error: "仅管理员可以查看立替审核記録。" }, { status: 403 });
    const params = new URL(request.url).searchParams;
    const parsed = querySchema.safeParse(Object.fromEntries(params));
    if (!parsed.success || [...params.keys()].some(key => params.getAll(key).length !== 1))
      return jsonResponse({ error: "审核記録筛选条件无效。" }, { status: 400 });
    const { data, error } = await supabase.rpc("admin_advance_history", {
      target_month: parsed.data.month, target_region: parsed.data.region ?? null, page_number: parsed.data.page,
    });
    if (error) throw error;
    return jsonResponse(advanceHistorySchema.parse(data));
  } catch (error) {
    console.error("Advance review history load failed.", error instanceof Error ? error.name : "UnknownError");
    return jsonResponse({ error: "无法读取立替审核記録，請重试。" }, { status: 503 });
  }
}
