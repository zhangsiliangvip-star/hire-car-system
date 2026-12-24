import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../lib/calendar-finance.ts", import.meta.url), "utf8");
const compiled = { exports: {} };
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
  { module: compiled, exports: compiled.exports });
const { calendarFinanceDate } = compiled.exports;
const page = readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");

test("calendar finance opens the selected date only when it belongs to the order", () => {
  assert.equal(calendarFinanceDate("2026-01-10", "2026-01-12", "2026-01-11"), "2026-01-11");
  assert.equal(calendarFinanceDate("2026-01-10", "2026-01-12", "2026-01-09"), undefined);
  assert.equal(calendarFinanceDate("2026-01-10", "2026-01-12", "2026-01-13"), undefined);
  assert.equal(calendarFinanceDate("2026-01-10", "", "2026-01-10"), "2026-01-10");
  assert.equal(calendarFinanceDate("2026-01-10", "", undefined), undefined);
});

test("desktop calendar cards have an independent finance action that stops card editing and dragging", () => {
  const actions = page.slice(page.indexOf('className="calendar-order-actions'), page.indexOf("{isSelectingSplit && selectedStartDate"));
  assert.match(page, /!\s*isCompactCalendar && <div className="calendar-order-actions/);
  assert.match(actions, /aria-label=\{`财务统计：\$\{order.customer\}`\}/);
  assert.match(actions, /title="财务统计"/);
  assert.match(actions, /event.stopPropagation\(\)/);
  assert.match(actions, /openAccounting\(order, calendarFinanceDate/);
  assert.match(page, /if \(\(event.target as HTMLElement\)\.closest\("button"\)\)/);
  assert.match(css, /\.calendar-finance-button/);
  assert.doesNotMatch(css, /\.mobile-calendar-view \.calendar-finance-button/);
  assert.doesNotMatch(page, /paddingTop: 22 \* calendarScale/);
});

test("desktop calendar keeps header controls and date row sticky while mobile keeps its internal date row sticky", () => {
  assert.match(css, /\.dashboard:has\(\.calendar-scroll\) \.dashboard-header\s*\{[^}]*position: sticky/);
  assert.match(css, /\.dashboard:has\(\.calendar-scroll\) \.calendar-toolbar\s*\{[^}]*position: sticky/);
  assert.match(css, /\.dashboard:has\(\.calendar-scroll\) \.calendar-date-header\s*\{[^}]*top: calc/);
  assert.match(css, /\.mobile-calendar-view \.calendar-date-header\s*\{[^}]*top: 0/);
  assert.match(page, /useCalendarSticky\(activeView === "calendar"\)/);
});
