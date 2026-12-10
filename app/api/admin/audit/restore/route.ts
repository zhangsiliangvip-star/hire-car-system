import { z } from "zod";
import { jsonResponse } from "@/lib/api-response";
import { verifyDeletePassword } from "@/lib/delete-password";
import { getAuthenticatedProfile } from "@/lib/supabase/authorization";

const restoreSchema = z.object({
  auditLogId: z.uuid(),
  deletePassword: z.string().max(1024),
}).strict();

export async function POST(request: Request) {
  try {
    const { supabase, profile } = await getAuthenticatedProfile();
    if (!profile) return jsonResponse({ error: "請先登录。" }, { status: 401 });
    if (profile.role !== "admin") {
      return jsonResponse({ error: "仅管理员可以恢复業務記録。" }, { status: 403 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "請求内容不是有效的 JSON。" }, { status: 400 });
    }
    const parsed = restoreSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse({ error: "恢复記録或削除密码格式无效。" }, { status: 400 });
    }
    const passwordCheck = verifyDeletePassword(parsed.data.deletePassword);
    if (!passwordCheck.configured) {
      return jsonResponse({ error: "服务器尚未配置削除专用密码。" }, { status: 503 });
    }
    if (!passwordCheck.valid) {
      return jsonResponse({ error: "削除专用密码错误，請检查后重试。" }, { status: 403 });
    }

    const { data, error } = await supabase.rpc("restore_business_record", {
      p_audit_log_id: parsed.data.auditLogId,
    });
    if (error) {
      if (error.code === "PGRST202") {
        return jsonResponse({ error: "数据库尚未应用记录恢复迁移，请先核对迁移历史并应用恢复迁移。" }, { status: 503 });
      }
      if (error.code === "42501") {
        return jsonResponse({ error: "仅管理员可以恢复業務記録。" }, { status: 403 });
      }
      if (error.code === "P0002") {
        return jsonResponse({ error: "删除記録不存在或已无法恢复。" }, { status: 404 });
      }
      if (error.code === "22023" && error.message.toLowerCase().includes("expired")) {
        return jsonResponse({ error: "恢复期限已过，该記録无法恢复。" }, { status: 410 });
      }
      if (["22023", "23502", "23503", "23505", "23514"].includes(error.code)) {
        return jsonResponse({ error: "記録无法安全恢复，可能已被重新建立或关联数据发生冲突；未覆盖现有数据。" }, { status: 409 });
      }
      throw error;
    }
    return jsonResponse({ ok: true, restored: data });
  } catch (error) {
    console.error("Failed to restore business record.", error);
    return jsonResponse({ error: "恢复業務記録失败，请刷新操作記録后重试。" }, { status: 500 });
  }
}
