import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));

function load(relative, mocks = {}) {
  const filename = path.join(root, ...relative.split(/[\\/]/));
  const compiled = { exports: {} };
  vm.runInNewContext(ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
    fileName: filename,
  }).outputText, {
    module: compiled,
    exports: compiled.exports,
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name),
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
