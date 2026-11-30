import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
function load(relative, mocks = {}, globals = {}) {
  const filename = fileURLToPath(new URL(`../${relative}`, import.meta.url));
  const output = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    fileName: filename,
  }).outputText;
  const compiled = { exports: {} };
  vm.runInNewContext(output, { module: compiled, exports: compiled.exports,
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name),
    Request, Response, Headers, URL, URLSearchParams, AbortController, console: { error() {} }, ...globals });
  return compiled.exports;
}
const schemas = load("lib/driver/advance-history.ts");
const { jsonResponse } = load("lib/api-response.ts");
const id = "f4000000-0000-4000-8000-000000000001";
const snapshot = { version: 2, status: "approved", category: "company", note: "",
  items: [{ id, detail: "Parking", amount: 800, receiptCount: 1 }] };
const history = { page: 1, hasNext: false, rows: [{
  id, orderId: id, orderName: "Test order", date: "2026-11-30", driver: "Test driver",
  occurredAt: "2026-11-30T08:00:00+00:00", actor: "Admin", actorHistorical: false,
  beforeKnown: true, before: { ...snapshot, version: 1, status: "pending",
    items: [{ ...snapshot.items[0], amount: 500 }] }, after: snapshot,
}] };
function api({ role = "admin", enabled = true, data = history, error = null } = {}) {
  const calls = [];
  const handler = load("app/api/admin/advance-history/route.ts", {
    "@/lib/api-response": { jsonResponse }, "@/lib/driver/advance-history": schemas,
    "@/lib/driver/test-runtime": { isDriverPwaEnabled: () => enabled },
    "@/lib/supabase/authorization": { getAuthenticatedProfile: async () => ({
      profile: role ? { role } : null, supabase: { rpc: async (name, args) => {
        calls.push({ name, args }); return { data, error };
      } },
    }) },
  });
  return { ...handler, calls };
}
test("history API requires admin, strict filters and valid database output", async () => {
  const get = query => new Request(`https://staff.example/api/admin/advance-history${query}`);
  for (const [options, status] of [[{ enabled: false }, 404], [{ role: null }, 401], [{ role: "user" }, 403]]) {
    const handler = api(options);
    assert.equal((await handler.GET(get("?month=2026-11"))).status, status);
    assert.equal(handler.calls.length, 0);
  }
  for (const query of ["", "?month=2026-13", "?month=2026-11&month=2026-10",
    "?month=2026-11&region=bad", "?month=2026-11&page=0", "?month=2026-11&extra=x"]) {
    const handler = api();
    assert.equal((await handler.GET(get(query))).status, 400);
    assert.equal(handler.calls.length, 0);
  }
  const handler = api();
  const response = await handler.GET(get(`?month=2026-11&region=${id}&page=1`));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert.deepEqual(await response.json(), history);
  assert.deepEqual(JSON.parse(JSON.stringify(handler.calls)), [{
    name: "admin_advance_history", args: { target_month: "2026-11", target_region: id, page_number: 1 },
  }]);
  assert.equal((await api({ data: { ...history, rows: [{ ...history.rows[0], after: null }] } })
    .GET(get("?month=2026-11"))).status, 503);
  assert.equal((await api({ error: { code: "XX000" } }).GET(get("?month=2026-11"))).status, 503);
});

test("history UI distinguishes exact before values from unknown historical states", () => {
  let state = 0;
  const rows = [...history.rows, { ...history.rows[0], id: id.replace(/1$/, "2"),
    actorHistorical: true, beforeKnown: false, before: null }];
  const values = ["2026-11", 1, 0, { ...history, rows }, false, ""];
  const { AdvanceReviewHistory } = load("components/advance-review-history.tsx", {
    react: { ...React, useEffect() {}, useState: () => [values[state++], () => {}] },
    "@/lib/driver/advance-history": schemas,
    "@/lib/audit": { formatAuditTime: value => value }, "@/lib/api-client": {},
  });
  const html = renderToStaticMarkup(React.createElement(AdvanceReviewHistory, { regionId: "", initialMonth: "2026-11" }));
  for (const text of ["Test order", "Test driver", "Admin", "操作前", "操作后", "¥500", "¥800",
    "已确认", "小票 1 张", "无法确定操作前内容", "显示当前账号名称"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /driver-finance-receipts/);
});
