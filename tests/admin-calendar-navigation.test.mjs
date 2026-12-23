import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8");
const helperStart = source.indexOf("function getInitialActiveRegionId(");
const helperEnd = source.indexOf("\nfunction SidebarIcon(", helperStart);
assert.ok(helperStart >= 0 && helperEnd > helperStart);
const context = { TOKYO_REGION_ID: "60000000-0000-4000-8000-000000000001", canViewAllRegions: role => role === "admin" || role === "guest",
  ALL_REGIONS_ID: "__all_regions__" };
vm.createContext(context);
vm.runInContext(ts.transpileModule(source.slice(helperStart, helperEnd), {
  compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText, context);

test("admin calendar starts in the logged-in admin's assigned region", () => {
  const regions = [
    { id: context.TOKYO_REGION_ID },
    { id: "hokkaido" },
  ];
  assert.equal(context.getInitialActiveRegionId({ role: "admin", regionId: "hokkaido" }, regions), "hokkaido");
  assert.equal(context.getInitialActiveRegionId({ role: "admin", regionId: "unknown" }, regions),
    context.TOKYO_REGION_ID);
  assert.equal(context.getInitialActiveRegionId({ role: "user", regionId: "hokkaido" }, regions), "hokkaido");
});

test("calendar month navigation clamps end-of-month dates across year boundaries", () => {
  const format = (date) => [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
  assert.equal(format(context.getCalendarDateInMonth(new Date(2026, 11, 31), 2027, 0)), "2027-01-31");
  assert.equal(format(context.getCalendarDateInMonth(new Date(2027, 0, 31), 2027, 1)), "2027-02-28");
  assert.equal(format(context.getCalendarDateInMonth(new Date(2028, 0, 31), 2028, 1)), "2028-02-29");
});

test("mobile month navigation updates the visible date window and cancels any old scroll anchor", () => {
  const navigationStart = source.indexOf("const navigateCalendarCenterDate = useCallback(");
  const navigationEnd = source.indexOf("const updateMobileCalendarVisibleRange", navigationStart);
  const navigation = source.slice(navigationStart, navigationEnd);
  assert.match(navigation, /calendarQueryDateRef\.current = dateKey/);
  assert.match(navigation, /calendarTodayRequestedRef\.current = true/);
  assert.match(navigation, /calendarAnchorRef\.current = null/);
  assert.match(navigation, /setMobileCalendarFirstMonth\(\(current\)/);
});
