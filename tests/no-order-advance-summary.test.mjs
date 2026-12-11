import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PGlite } from "@electric-sql/pglite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));

function load(relative, mocks = {}) {
  const filename = path.join(root, ...relative.split(/[\\/]/));
  const compiled = { exports: {} };
  vm.runInNewContext(ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    fileName: filename,
  }).outputText, {
    module: compiled,
    exports: compiled.exports,
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name),
    Request, Response, Headers, URL, URLSearchParams, AbortController, console,
  });
  return compiled.exports;
}

const summary = load("lib/vehicle-finance-summary.ts", {
  "@/lib/vehicle-order": { compareVehicleNames: () => 0 },
});
const noOrder = load("lib/driver/no-order-advances.ts");

test("approved no-order advances are separate vehicle costs and reduce monthly profit", () => {
  const vehicle = {
    id: "vehicle-1", regionId: "region-1", name: "Fleet 1", plate: "TEST-01",
    defaultParkingFee: 0, defaultInsuranceFee: 0,
  };
  const rows = summary.summarizeVehicles("2026-12", [vehicle], [], [{
    regionId: "region-1", vehicleName: "Fleet 1", vehicleId: "vehicle-1",
    requestAmount: 12000, driverAdvances: 1000, noOrderAdvances: 3500,
    companyExpenses: 500, driverWages: 4000,
  }]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].noOrderAdvances, 3500);
  assert.equal(rows[0].profit, 3000);
  assert.equal(summary.totalVehicleSummaries(rows).noOrderAdvances, 3500);
});

test("driver payment totals count each no-order line as an advance without changing wages", () => {
  const { summarizeDriverPayments } = load("lib/driver-payment.ts", {
    "@/lib/vehicle-compliance": { getJapanDate: () => "2026-12-01" },
    "@/lib/driver-address": { splitDriverAddress: () => ({ address: "", postalCode: "" }) },
    "@/lib/phone-format": { formatMobilePhone: value => value },
  });
  const driver = { id: "driver-1", regionId: "region-1", name: "Test Driver", companyName: "Test Co" };
  const rows = [
    { driver: driver.name, company: "Test Co", regionId: "region-1", serviceDate: "2026-12-03",
      time: "09:00", customer: "Regular order", vehicleNumber: "TEST-01", driverAdvances: 700,
      overtimeHours: 0, overtimeFee: 0, percentageWage: 0, fixedWage: 5000, bonusWage: 0,
      totalWage: 5000, accountingAssignee: "" },
    { driver: driver.name, company: "Test Co", regionId: "region-1", serviceDate: "2026-12-03",
      time: "00:00", customer: "No-order advance: supplies", vehicleNumber: "TEST-01", driverAdvances: 3500,
      overtimeHours: 0, overtimeFee: 0, percentageWage: 0, fixedWage: 0, bonusWage: 0,
      totalWage: 0, accountingAssignee: "No order" },
  ];

  const [payment] = summarizeDriverPayments(rows, [], "2026-12", [driver]);
  assert.equal(payment.advances, 4200);
  assert.equal(payment.remuneration, 5000);
  assert.equal(payment.total, 9200);
});

test("driver wage summaries add approved no-order advances without changing base wage", () => {
  const wages = noOrder.includeApprovedNoOrderAdvancesInWages([
    { date: "2026-12-03", base: 5000, bonus: 400, overtime: 200, advances: 700 },
  ], [
    { status: "approved", serviceDate: "2026-12-03", items: [{ amount: 3500 }, { amount: 500 }] },
    { status: "approved", serviceDate: "2026-12-04", items: [{ amount: 900 }] },
    { status: "rejected", serviceDate: "2026-12-03", items: [{ amount: 10000 }] },
    { status: "canceled", serviceDate: "2026-12-04", items: [{ amount: 10000 }] },
  ]);

  assert.deepEqual(JSON.parse(JSON.stringify(wages)), [
    { date: "2026-12-03", base: 5000, bonus: 400, overtime: 200, advances: 4700 },
    { date: "2026-12-04", base: 0, bonus: 0, overtime: 0, advances: 900 },
  ]);
});

test("driver wage summaries retain all orders on the same day", () => {
  const wages = noOrder.includeApprovedNoOrderAdvancesInWages([
    { date: "2026-12-03", base: 5000, bonus: 0, overtime: 0, advances: 700 },
    { date: "2026-12-03", base: 6000, bonus: 0, overtime: 0, advances: 300 },
  ], [
    { status: "approved", serviceDate: "2026-12-03", items: [{ amount: 400 }] },
  ]);
  assert.equal(wages.length, 2);
  assert.equal(wages.reduce((sum, row) => sum + row.base, 0), 11000);
  assert.equal(wages.reduce((sum, row) => sum + row.advances, 0), 1400);
  const separate = noOrder.includeApprovedNoOrderAdvancesInWages([
    { date: "2026-12-03", orderId: "first", base: 5000, bonus: 0, overtime: 0, advances: 700 },
    { date: "2026-12-03", orderId: "second", base: 6000, bonus: 0, overtime: 0, advances: 300 },
  ], [{ status: "approved", serviceDate: "2026-12-03", items: [{ amount: 400 }] }], true);
  assert.deepEqual(JSON.parse(JSON.stringify(separate.map(row => [row.orderId ?? null, row.advances]))),
    [["first", 700], ["second", 300], [null, 400]]);
});

test("operator names are resolved for administrators without changing the original RPC", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const admin = "00000000-0000-4000-8000-000000000001";
  const driver = "00000000-0000-4000-8000-000000000002";
  const unknown = "00000000-0000-4000-8000-000000000003";
  await db.exec(`
    create role anon; create role authenticated;
    create table public.profiles(id uuid primary key, full_name text);
    create table public.drivers(id uuid, region_id uuid, name text);
    create table public.driver_auth_links(user_id uuid, driver_id uuid, region_id uuid);
    create function public.is_admin() returns boolean language sql as
      $$select coalesce(current_setting('test.is_admin', true), 'true') = 'true'$$;
    create function public.admin_driver_no_order_advances(text, uuid, date, uuid, uuid, text)
      returns jsonb language sql as $$select jsonb_build_array(jsonb_build_object('events', jsonb_build_array(
        jsonb_build_object('actorId', '${admin}'), jsonb_build_object('actorId', '${driver}'),
        jsonb_build_object('actorId', '${unknown}'), jsonb_build_object('actorId', null))))$$;
    insert into public.profiles values ('${admin}', 'Admin Name'), ('${driver}', '');
    insert into public.drivers values ('${driver}', '${admin}', 'Driver Name');
    insert into public.driver_auth_links values ('${driver}', '${driver}', '${admin}');
  `);
  await db.exec(readFileSync(new URL("../supabase/migrations/20270115000000_no_order_advance_actor_names.sql", import.meta.url), "utf8"));
  const query = "select public.admin_driver_no_order_advances_v2('2026-12', null, null, null, null, null) as claims";
  const result = await db.query(query);
  assert.deepEqual(result.rows[0].claims[0].events.map(event => event.actorName),
    ["Admin Name", "Driver Name", "未知账号", "系统"]);
  const legacy = await db.query("select public.admin_driver_no_order_advances('2026-12', null, null, null, null, null) as claims");
  assert.equal(Object.hasOwn(legacy.rows[0].claims[0].events[0], "actorName"), false);
  await db.exec("set test.is_admin = 'false'");
  await assert.rejects(db.query(query), /Admin required/);
});

const claimId = "c6000000-0000-4000-8000-000000000001";
const row = {
  id: claimId, driverId: claimId, regionId: claimId, vehicleId: claimId,
  serviceDate: "2026-12-01", companyName: "Test Co", status: "canceled", version: 3,
  items: [{ id: claimId, detail: "Parking", amount: 200,
    receipt: `${claimId}/2026-12-01/${claimId}/${claimId}/${claimId}.jpg` }],
  submittedAt: "2026-12-01T00:00:00Z", reviewedAt: null, reviewNote: "",
  canceledAt: null, cancelNote: "Test", driverName: "Driver", vehicleName: "Car", vehiclePlate: "123",
  events: [{ occurredAt: "2026-12-01T00:00:00Z", actorId: claimId,
    actorName: "Admin Name", snapshot: { status: "canceled" } }],
};

test("name-enabled API preserves the old response for existing clients", async () => {
  const calls = [];
  const { jsonResponse } = load("lib/api-response.ts");
  const handler = load("app/api/admin/no-order-advances/route.ts", {
    "@/lib/api-response": { jsonResponse },
    "@/lib/driver/no-order-advances": noOrder,
    "@/lib/driver/assignment-action": {},
    "@/lib/driver/test-runtime": { isDriverPwaEnabled: () => true },
    "@/lib/supabase/authorization": { getAuthenticatedProfile: async () => ({
      profile: { role: "admin" }, supabase: { rpc: async name => {
        calls.push(name);
        const event = name.endsWith("_v2") ? row.events[0] :
          Object.fromEntries(Object.entries(row.events[0]).filter(([key]) => key !== "actorName"));
        return { data: [{ ...row, events: [event] }], error: null };
      } },
    }) },
  });
  const get = query => handler.GET(new Request(`https://staff.example/api/admin/no-order-advances?month=2026-12${query}`));
  const legacy = await get("");
  assert.equal(legacy.status, 200);
  assert.equal(Object.hasOwn((await legacy.json())[0].events[0], "actorName"), false);
  const updated = await get("&actorNames=true");
  assert.equal(updated.status, 200);
  assert.equal((await updated.json())[0].events[0].actorName, "Admin Name");
  assert.deepEqual(calls, ["admin_driver_no_order_advances", "admin_driver_no_order_advances_v2"]);
  assert.equal((await get("&actorNames=false")).status, 400);
});

test("admin displays colored statuses, gray canceled records and operator names", () => {
  let state = 0;
  const rows = ["pending", "approved", "rejected", "canceled"].map(status => ({ ...row, id: status, status }));
  const values = ["", "", "", "", rows, 0, "", false, "", "", {}, ""];
  const { NoOrderAdvanceAdmin } = load("components/no-order-advance-admin.tsx", {
    react: { ...React, useEffect() {}, useState: () => [values[state++], () => {}] },
    "next/image": { default: () => null },
    "@/lib/supabase/browser": {},
    "@/lib/driver/no-order-advances": noOrder,
  });
  const html = renderToStaticMarkup(React.createElement(NoOrderAdvanceAdmin, {
    month: "2026-12", onMonthChange() {}, regionId: null, drivers: [], vehicles: [],
  }));
  for (const text of ["待审核", "已通过", "已驳回", "已取消", "bg-amber-100",
    "bg-emerald-100", "bg-rose-100", "bg-slate-200", "border-slate-300 bg-slate-100",
    "操作人：", "Admin Name", "（当前名称）"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, new RegExp(`操作人：${claimId}`));
});
