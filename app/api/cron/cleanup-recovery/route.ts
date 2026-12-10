import { z } from "zod";
import { jsonResponse } from "@/lib/api-response";
import { createAdminClient } from "@/lib/supabase/admin";
import { readAllPages } from "@/lib/supabase/pagination";

const receiptPathsSchema = z.array(z.object({
  bucket: z.enum(["driver-finance-receipts", "driver-fuel-receipts"]),
  path: z.string().min(1).max(500),
}).strict());

const recoveryRowSchema = z.object({
  recovery_id: z.uuid(),
  receipt_paths: z.json(),
}).strict();

export async function GET(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return jsonResponse({ error: "恢复快照清理任务尚未配置。" }, { status: 503 });
  }
  if (request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return jsonResponse({ error: "未授权的清理请求。" }, { status: 401 });
  }

  try {
    const admin = createAdminClient();
    const now = new Date().toISOString();
    const expiredRows = await readAllPages((from, to) => admin
      .from("business_recovery_snapshots")
      .select("recovery_id, receipt_paths")
      .lte("expires_at", now)
      .order("expires_at", { ascending: true })
      .range(from, to));
    const activeRows = await readAllPages((from, to) => admin
      .from("business_recovery_snapshots")
      .select("receipt_paths")
      .gt("expires_at", now)
      .range(from, to));
    const { data: activeReceiptRows, error: activeReceiptsError } =
      await admin.rpc("active_business_receipt_paths");
    if (activeReceiptsError) throw activeReceiptsError;
    const expired = z.array(recoveryRowSchema).parse(expiredRows);
    const activePaths = new Set<string>();
    for (const row of activeRows) {
      const paths = receiptPathsSchema.safeParse(row.receipt_paths);
      if (!paths.success) throw new Error("Invalid active recovery receipt paths.");
      for (const receipt of paths.data) {
        activePaths.add(`${receipt.bucket}\0${receipt.path}`);
      }
    }
    for (const receipt of activeReceiptRows ?? []) {
      activePaths.add(`${receipt.bucket}\0${receipt.path}`);
    }
    const pathsByBucket = new Map<"driver-finance-receipts" | "driver-fuel-receipts", Set<string>>([
      ["driver-finance-receipts", new Set()],
      ["driver-fuel-receipts", new Set()],
    ]);
    for (const row of expired) {
      const paths = receiptPathsSchema.safeParse(row.receipt_paths);
      if (!paths.success) {
        throw new Error(`Invalid stored recovery receipt paths for ${row.recovery_id}.`);
      }
      for (const receipt of paths.data) {
        if (!activePaths.has(`${receipt.bucket}\0${receipt.path}`)) {
          const bucketPaths = pathsByBucket.get(receipt.bucket);
          if (!bucketPaths) throw new Error("Unsupported recovery receipt bucket.");
          bucketPaths.add(receipt.path);
        }
      }
    }

    for (const [bucket, paths] of pathsByBucket) {
      const entries = [...paths];
      for (let index = 0; index < entries.length; index += 100) {
        const { error } = await admin.storage.from(bucket).remove(entries.slice(index, index + 100));
        if (error) throw error;
      }
    }
    const expiredIds = expired.map(row => row.recovery_id);
    if (expiredIds.length) {
      const { error } = await admin.from("business_recovery_snapshots")
        .delete().in("recovery_id", expiredIds);
      if (error) throw error;
    }
    return jsonResponse({ ok: true, removedSnapshots: expiredIds.length });
  } catch (error) {
    console.error("Failed to clean expired recovery snapshots.", error);
    return jsonResponse({ error: "无法清理过期恢复快照，请检查服务端日志。" }, { status: 500 });
  }
}
