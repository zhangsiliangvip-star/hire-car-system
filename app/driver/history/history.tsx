"use client";

import { useEffect, useState } from "react";
import DriverNavigation from "@/app/driver/navigation";
import { driverCalendarSchema, type DriverCalendarEntry } from "@/lib/driver/calendar";
import { financeDataSchema, type FinanceData } from "@/lib/driver/finance";
import { japanDate } from "@/lib/driver/orders";
import { createClient } from "@/lib/supabase/browser";

type MonthData = {
  month: string;
  orders: DriverCalendarEntry[] | null;
  finance: FinanceData | null;
  errors: string[];
};

const yen = (amount: number) => `¥${amount.toLocaleString("ja-JP")}`;
const statusLabels = { pending: "待后台确认", approved: "已确认入账", rejected: "已退回" };

export default function DriverHistory({ initialMonth }: { initialMonth?: string } = {}) {
  const [month, setMonth] = useState(() => initialMonth ?? japanDate().slice(0, 7));
  const [data, setData] = useState<MonthData | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    async function read(url: string, label: string) {
      const response = await fetch(url, { cache: "no-store", signal: controller.signal });
      if (response.status === 401) {
        location.replace("/driver/login?next=%2Fdriver%2Fhistory");
        throw new Error("登录已失效。");
      }
      if (!response.ok) throw new Error(`${label}读取失败，請重新打开页面重试。`);
      return response.json();
    }
    async function load() {
      const results = await Promise.allSettled([
        read(`/api/driver/calendar?month=${encodeURIComponent(month)}`, "訂単").then(value => {
          const parsed = driverCalendarSchema.parse(value);
          if (parsed.month !== month) throw new Error("訂単月份不一致，請重新打开页面重试。");
          return parsed.entries;
        }),
        read(`/api/driver/finance?month=${encodeURIComponent(month)}&orderDetails=1`, "财务").then(value => {
          const parsed = financeDataSchema.parse(value);
          if ([...parsed.trips, ...parsed.wages].some(item => !item.date.startsWith(`${month}-`)))
            throw new Error("财务月份不一致，請重新打开页面重试。");
          return parsed;
        }),
      ]);
      if (!active || controller.signal.aborted || document.visibilityState !== "visible") return;
      const errors = results.flatMap((result, index) => {
        if (result.status === "fulfilled") return [];
        console.error("Driver history load failed.", result.reason);
        return [`${["訂単", "财务"][index]}读取失败，請重新打开页面重试。`];
      });
      setData({ month,
        orders: results[0].status === "fulfilled" ? results[0].value : null,
        finance: results[1].status === "fulfilled" ? results[1].value : null,
        errors,
      });
    }
    function visibility() {
      if (document.visibilityState === "hidden") { controller.abort(); setData(null); }
      else setRevision(value => value + 1);
    }
    document.addEventListener("visibilitychange", visibility);
    const { data: subscription } = createClient("driver").auth.onAuthStateChange(event => {
      if (event === "SIGNED_OUT") { controller.abort(); setData(null); location.replace("/driver/login"); }
    });
    void load();
    return () => {
      active = false; controller.abort(); subscription.subscription.unsubscribe();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [month, revision]);

  const loaded = data?.month === month ? data : null;
  const dates = loaded ? [...new Set([
    ...(loaded.orders ?? []).map(item => item.date),
    ...(loaded.finance?.trips ?? []).filter(item => item.claims.length || item.existingOvertimeHours > 0).map(item => item.date),
    ...(loaded.finance?.wages ?? []).map(item => item.date),
  ])].sort((a, b) => b.localeCompare(a)) : [];
  return <main className="driver-main">
    <DriverNavigation active="history" />
    <h1>履歴</h1>
    <label className="driver-field">查询月份<input type="month" value={month} min="0001-01"
      onChange={event => { if (event.target.value) setMonth(event.target.value); }} /></label>
    {!loaded ? null : <>
      {!dates.length && !loaded.errors.length && <p className="driver-empty">本月暂无訂単或财务記録。</p>}
      {dates.map(date => {
        const orders = loaded.orders?.filter(item => item.date === date) ?? [];
        const trips = loaded.finance?.trips.filter(item => item.date === date &&
          (item.claims.length || item.existingOvertimeHours > 0)) ?? [];
        const wages = loaded.finance?.wages.filter(item => item.date === date) ?? [];
        const orderIds = [...new Set([...orders.map(order => order.orderId),
          ...wages.flatMap(wage => wage.orderId ? [wage.orderId] : []),
          ...trips.flatMap(trip => trip.orderId ? [trip.orderId] : [])])];
        const unassignedWages = wages.filter(wage => !wage.orderId);
        const unassignedTrips = trips.filter(trip => !trip.orderId);
        const dailyWage = wages.reduce((sum, wage) => sum + wage.base + wage.bonus + wage.overtime, 0);
        return <section className="driver-card driver-history-card" key={date} aria-label={`${date}履歴`}>
          <h2>{date}</h2>
          {orderIds.map(orderId => {
            const orderWages = wages.filter(wage => wage.orderId === orderId);
            const orderTrips = trips.filter(trip => trip.orderId === orderId);
            const name = orders.find(order => order.orderId === orderId)?.orderName ||
              orderWages.find(wage => wage.orderName)?.orderName ||
              orderTrips.find(trip => trip.orderName)?.orderName || "訂単内容未填写";
            return <div key={orderId}>
              <div className="driver-row driver-history-row"><span>订单名称</span><strong>{name}</strong></div>
              <div className="driver-row driver-history-row"><span>订单工资</span>
                <strong>{orderWages.length ? yen(orderWages.reduce((sum, wage) =>
                  sum + wage.base + wage.bonus + wage.overtime, 0)) : "未核算"}</strong></div>
              <div className="driver-row driver-history-row"><span>后台已记立替</span>
                <strong>{yen(orderWages.reduce((sum, wage) => sum + wage.advances, 0))}</strong></div>
              {orderTrips.flatMap(trip => trip.claims.filter(claim => claim.category !== "overtime")
                .map((claim, index) => <div className="driver-row driver-history-row"
                  key={`${trip.assignmentId}-${claim.claimId || claim.category}-${index}`}>
                  <span>申报立替</span>
                  <strong>{yen(claim.expenses.reduce((sum, item) => sum + item.amount, 0))} · {statusLabels[claim.status]}</strong>
                </div>))}
            </div>;
          })}
          {unassignedWages.some(wage => wage.advances) && <div className="driver-row driver-history-row">
            <span>无订单立替</span><strong>{yen(unassignedWages.reduce((sum, wage) => sum + wage.advances, 0))}</strong>
          </div>}
          {unassignedTrips.flatMap(trip => trip.claims.filter(claim => claim.category !== "overtime")
            .map((claim, index) => <div className="driver-row driver-history-row" key={`${trip.assignmentId}-${index}`}>
              <span>立替</span><strong>{yen(claim.expenses.reduce((sum, item) => sum + item.amount, 0))}
                {" · "}{statusLabels[claim.status]}</strong>
            </div>))}
          <div className="driver-row driver-history-row"><span>当日工资</span>
            <strong>{wages.length ? yen(dailyWage) : "未核算"}</strong>
          </div>
        </section>;
      })}
    </>}
  </main>;
}
