import { z } from "zod";
import { jsonResponse } from "@/lib/api-response";
import { requireDriver } from "@/lib/driver/authorization";
import { isDriverActionOrigin } from "@/lib/driver/assignment-action";
import { isDriverPwaTestMode } from "@/lib/driver/test-runtime";
import {
  driverNoOrderAdvanceDataSchema,
  noOrderAdvanceClaimSchema,
  noOrderAdvanceSubmissionSchema,
} from "@/lib/driver/no-order-advances";

export async function GET(request: Request) {
  try {
    const identity = await requireDriver();
    if (identity.response) return identity.response;
    const params = new URL(request.url).searchParams;
    const query = z.object({ month: z.string().regex(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/) }).strict()
      .safeParse(Object.fromEntries(params));
    if (!query.success || [...params.keys()].some(key => params.getAll(key).length !== 1)) {
      return jsonResponse({ error: "月份无效。" }, { status: 400 });
    }
    const { data, error } = await identity.supabase.rpc("driver_no_order_advance_data", {
      target_month: query.data.month,
    });
    if (error) {
      console.error("Driver no-order advance read rejected.", { code: error.code });
      return jsonResponse({ error: "无订单立替读取失败，请重试。" }, { status: 503 });
    }
    return jsonResponse(driverNoOrderAdvanceDataSchema.parse(data));
  } catch (error) {
    console.error("Driver no-order advance read failed.", error);
    return jsonResponse({ error: "无法读取无订单立替。" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const identity = await requireDriver();
    if (identity.response) return identity.response;
    if (!isDriverActionOrigin(request, process.env.NODE_ENV === "development" && isDriverPwaTestMode())) {
      return jsonResponse({ error: "请求来源无效。" }, { status: 403 });
    }
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
      return jsonResponse({ error: "请使用JSON提交。" }, { status: 415 });
    }
    const text = await request.text();
    if (text.length > 65536) return jsonResponse({ error: "明细过多。" }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return jsonResponse({ error: "JSON无效。" }, { status: 400 }); }
    const parsed = noOrderAdvanceSubmissionSchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ error: "请检查日期、车辆、费用明细和小票。" }, { status: 400 });
    const submission = parsed.data;
    const { data, error } = await identity.supabase.rpc("submit_driver_no_order_advance", {
      target_claim: submission.id,
      target_date: submission.serviceDate,
      target_vehicle: submission.vehicleId,
      expected_version: submission.expectedVersion,
      target_request: submission.requestId,
      target_items: submission.items,
    });
    if (error) {
      const conflict = error.code === "40001";
      if (conflict) console.warn("Driver no-order advance conflict.", { code: error.code });
      else console.error("Driver no-order advance submission rejected.", { code: error.code });
      return jsonResponse({
        error: conflict
          ? "申报状态已变化，请刷新财务页核对后再提交。"
          : "申报未确认，请核对日期、车辆及小票后重试。",
      }, { status: conflict ? 409 : error.code === "42501" ? 403 :
        ["22023", "22P02", "23514"].includes(error.code) ? 422 : 503 });
    }
    const claim = noOrderAdvanceClaimSchema.parse(data);
    if (claim.id !== submission.id || claim.status !== "pending" ||
      claim.version !== submission.expectedVersion + 1) {
      throw new Error("No-order advance submission result does not match request");
    }
    return jsonResponse({ claim });
  } catch (error) {
    console.error("Driver no-order advance submission failed.", error);
    return jsonResponse({ error: "无订单立替提交失败，请刷新核对。" }, { status: 500 });
  }
}
