import { z } from "zod";
import { getAuthenticatedProfile } from "@/lib/supabase/authorization";
import { createAdminClient } from "@/lib/supabase/admin";
import { jsonResponse } from "@/lib/api-response";
import { auditTableNames } from "@/lib/audit";

const filtersSchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  table: z.enum(auditTableNames).optional(),
  action: z.enum(["INSERT", "UPDATE", "DELETE", "RESTORE"]).optional(),
  actor: z.string().trim().min(1).max(200).optional(),
  region: z.string().uuid().optional(),
  record: z.string().uuid().optional(),
  start: z.iso.date().optional(),
  end: z.iso.date().optional(),
}).strict().refine((value) => !value.start || !value.end || value.start <= value.end, {
  message: "开始日期不能晚于结束日期。",
});

export async function GET(request: Request) {
  try {
    const { supabase, profile } = await getAuthenticatedProfile();
    if (!profile) return jsonResponse({ error: "請先登录。" }, { status: 401 });
    if (profile.role !== "admin") {
      return jsonResponse({ error: "仅管理员可以查看操作記録。" }, { status: 403 });
    }
    const parsed = filtersSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!parsed.success) {
      return jsonResponse({ error: "操作記録筛选条件无效，請检查日期或页码。" }, { status: 400 });
    }
    const filters = parsed.data;
    let query = supabase.from("audit_logs").select("*")
      .order("occurred_at", { ascending: false }).order("id", { ascending: false });
    if (filters.table) query = query.eq("table_name", filters.table);
    if (filters.action) query = query.eq("action", filters.action);
    if (filters.region) query = query.eq("region_id", filters.region);
    if (filters.record) query = query.eq("record_id", filters.record);
    if (filters.actor) {
      query = query.ilike("actor_name", `%${filters.actor.replace(/[\\%_]/g, "\\$&")}%`);
    }
    if (filters.start) query = query.gte("occurred_at", `${filters.start}T00:00:00+09:00`);
    if (filters.end) query = query.lte("occurred_at", `${filters.end}T23:59:59.999999+09:00`);
    const offset = (filters.page - 1) * 50;
    const { data, error } = await query.range(offset, offset + 50);
    if (error) throw error;
    const logs = (data ?? []).slice(0, 50);
    const deleteLogs = logs.filter(log => log.action === "DELETE");
    const recoveryIds = [...new Set(deleteLogs.flatMap(log => log.recovery_id ? [log.recovery_id] : []))];
    const deleteLogIds = deleteLogs.map(log => log.id);
    const admin = createAdminClient();
    const [recoveriesResult, restoresResult] = await Promise.all([
      recoveryIds.length
        ? admin.from("business_recovery_snapshots")
          .select("recovery_id, expires_at, restored_at")
          .in("recovery_id", recoveryIds)
        : Promise.resolve({ data: [], error: null }),
      deleteLogIds.length
        ? admin.from("audit_logs")
          .select("restored_from_log_id")
          .eq("action", "RESTORE")
          .in("restored_from_log_id", deleteLogIds)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (recoveriesResult.error) throw recoveriesResult.error;
    if (restoresResult.error) throw restoresResult.error;
    const recoveries = new Map((recoveriesResult.data ?? []).map(snapshot => [snapshot.recovery_id, snapshot]));
    const restoredLogIds = new Set((restoresResult.data ?? [])
      .flatMap(log => log.restored_from_log_id ? [log.restored_from_log_id] : []));
    const now = Date.now();
    return jsonResponse({
      logs: logs.map(log => {
        const recovery = log.recovery_id ? recoveries.get(log.recovery_id) : undefined;
        const legacyRestorable = log.action === "DELETE" &&
          !log.recovery_id &&
          !["orders", "companies"].includes(log.table_name) &&
          log.before_data !== null &&
          Date.parse(log.occurred_at) > now - 24 * 60 * 60 * 1000;
        const recoveryStatus = log.action !== "DELETE"
          ? null
          : restoredLogIds.has(log.id) || recovery?.restored_at
            ? "restored"
            : recovery && Date.parse(recovery.expires_at) > now
              ? "available"
              : legacyRestorable
                ? "available"
                : log.recovery_id || log.before_data
                  ? "expired"
                  : "unavailable";
        return {
          ...log,
          recovery_expires_at: recovery?.expires_at ??
            log.recovery_expires_at ??
            (legacyRestorable ? new Date(Date.parse(log.occurred_at) + 24 * 60 * 60 * 1000).toISOString() : null),
          recovery_status: recoveryStatus,
        };
      }),
      hasNext: (data?.length ?? 0) > 50,
      page: filters.page,
    });
  } catch (error) {
    console.error("Failed to load audit history.", error);
    return jsonResponse({ error: "无法读取操作記録，請检查网络及操作留痕数据库迁移。" }, { status: 500 });
  }
}
