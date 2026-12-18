import { z } from "zod";
import { jsonResponse } from "@/lib/api-response";
import { requireDriver } from "@/lib/driver/authorization";
import { reportVehicleOptionsSchema } from "@/lib/driver/reports";

const orderRowsSchema = z.array(z.object({
  order_id: z.uuid(),
  service_date: z.iso.date(),
}).passthrough());

export async function GET(request: Request) {
  try {
    const identity = await requireDriver();
    if (identity.response) return identity.response;
    const params = new URL(request.url).searchParams;
    const date = z.iso.date().safeParse(params.get("date"));
    if (!date.success || [...params.keys()].some(key => key !== "date") || params.getAll("date").length !== 1)
      return jsonResponse({ error: "請選択有效的日報日期。" }, { status: 400 });
    const [vehicles, orders, history] = await Promise.all([
      identity.supabase.rpc("driver_report_vehicles"),
      identity.supabase.rpc("driver_orders", { target_date: date.data }),
      identity.supabase.rpc("driver_historical_orders_v2", { target_date: date.data }),
    ]);
    if (vehicles.error || orders.error || history.error) {
      console.error("Driver report options rejected.", {
        vehiclesCode: vehicles.error?.code, ordersCode: orders.error?.code, historyCode: history.error?.code,
      });
      return jsonResponse({ error: "无法确认车辆或当天订单，請重试。" }, { status: 503 });
    }
    const assigned = orderRowsSchema.parse(orders.data);
    const historical = orderRowsSchema.parse(history.data);
    if ([...assigned, ...historical].some(order => order.service_date !== date.data))
      throw new Error("Report order date mismatch.");
    return jsonResponse(reportVehicleOptionsSchema.parse({
      serviceDate: date.data, vehicles: vehicles.data, hasOrders: assigned.length > 0 || historical.length > 0,
    }));
  } catch (error) {
    console.error("Driver report options failed.", error);
    return jsonResponse({ error: "无法确认车辆或当天订单，請重试。" }, { status: 500 });
  }
}
