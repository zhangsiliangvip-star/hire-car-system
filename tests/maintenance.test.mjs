import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import vm from "node:vm";

const source = readFileSync(new URL("../lib/maintenance.ts", import.meta.url), "utf8");
const compiled = { exports: {} };
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
  { module: compiled, exports: compiled.exports });
const { isMaintenanceEnabled, maintenanceResponse } = compiled.exports;

test("maintenance is opt-in and defaults to normal operation", () => {
  assert.equal(isMaintenanceEnabled(undefined), false);
  assert.equal(isMaintenanceEnabled("false"), false);
  assert.equal(isMaintenanceEnabled("TRUE"), false);
  assert.equal(isMaintenanceEnabled("true"), true);
});

test("maintenance protects website and API routes with explicit retry guidance", () => {
  const page = maintenanceResponse("/driver/calendar");
  assert.equal(page.status, 503);
  assert.equal(page.html, true);
  assert.match(page.body, /系统维护中/);
  assert.match(page.body, /システムメンテナンス中/);
  assert.equal(page.headers["Cache-Control"], "no-store, max-age=0");
  assert.equal(page.headers["Retry-After"], "300");
  for (const path of ["/api", "/api/data", "/api/driver/report-submit"]) {
    const api = maintenanceResponse(path);
    assert.equal(api.status, 503);
    assert.equal(api.html, false);
    assert.equal(api.body.error, "系统维护中，请稍后再试。");
  }
  const proxy = readFileSync(new URL("../proxy.ts", import.meta.url), "utf8");
  assert.ok(proxy.indexOf("isMaintenanceEnabled(process.env.MAINTENANCE_MODE)") <
    proxy.indexOf("getSupabaseConfig()"));
});
