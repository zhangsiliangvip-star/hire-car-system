import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { writeFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const require = createRequire(import.meta.url);
function load(relative, mocks = {}, globals = {}) {
  const filename = fileURLToPath(new URL(`../${relative}`, import.meta.url));
  const output = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    fileName: filename,
  }).outputText;
  const compiled = { exports: {} };
  vm.runInNewContext(output, { module: compiled, exports: compiled.exports,
    require: name => Object.hasOwn(mocks, name) ? mocks[name] :
      name === "@/app/driver/navigation" ? load("app/driver/navigation.tsx", mocks, globals) :
      name === "@/components/report-duty-fields" ? load("components/report-duty-fields.tsx", { "@/lib/driver/reports": reports }) :
      name === "@/components/driver-report-duty-rows" ? load("components/driver-report-duty-rows.tsx", { "@/lib/driver/reports": reports }) :
      name === "@/lib/driver/report-draft" ? load("lib/driver/report-draft.ts") :
      name === "./report.module.css" ? { default: { report: "driver-report", floatingActions: "driver-report-actions",
        dateAndPassengers: "driver-report-date-passengers", driverFields: "driver-report-driver-fields",
        dutyTimes: "driver-report-duty-times", dateField: "driver-report-date-field", vehicleField: "driver-report-vehicle-field",
        vehicleTrigger: "driver-report-vehicle-trigger", vehiclePicker: "driver-report-vehicle-picker",
        reportChoice: "driver-report-choice", draftChoice: "driver-report-draft-choice", deleteDraft: "driver-report-delete-draft" } } : require(name),
    Request, Response, Headers, URL, Date, Intl, Error, process, queueMicrotask, console: { error() {} }, ...globals,
  });
  return compiled.exports;
}
const reports = load("lib/driver/reports.ts");
const { jsonResponse } = load("lib/api-response.ts");
const reportDrafts = load("lib/driver/report-draft.ts");
const id = "c6000000-0000-4000-8000-000000000001";
const fixture = {
  id, serviceDate: "2026-10-27", version: 1,
  departedAt: "2026-10-27T23:00:00+09:00", departureAddress: "Synthetic depot", departureKm: 100,
  returnedAt: "2026-10-28T02:30:00+09:00", returnAddress: "Synthetic return", returnKm: 142.5,
  stops: [], rests: [
    { startedAt: "2026-10-27T23:30:00+09:00", endedAt: "2026-10-28T00:00:00+09:00" },
    { startedAt: "2026-10-28T01:00:00+09:00", endedAt: "2026-10-28T01:15:00+09:00" },
  ],
};
const checkout = { reportId: null, expectedVersion: 0, requestId: id, action: "checkout",
  payload: { useDefault: false, address: "Synthetic depot", km: 100, departedAt: fixture.departedAt } };
const defaultsFixture = { serviceDate: fixture.serviceDate, driverName: "Linked driver",
  orders: [{ assignmentId: id, orderName: "Linked order name", time: "09:00", pickup: "Airport", destination: "Hotel",
    vehicleNumber: "Linked plate", depot: { name: "Vehicle owner", address: "Owner garage" } },
  { assignmentId: id.replace(/1$/, "2"), orderName: "Second order name", time: "14:00", pickup: "Hotel", destination: "Airport",
    vehicleNumber: "Second plate", depot: null }] };

function memoryStorage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
}
const walkElements = node => !React.isValidElement(node) ? [] :
  [node, ...React.Children.toArray(node.props.children).flatMap(walkElements)];

function draftHarness({ storage = memoryStorage(), user = id, saved = fixture, savedReports, details = [],
  cloudDrafts = [], createdReport, initialReportId, initialDate, status = 200, disableHeaderAfterDraft = false,
  hasOrders = true, beforeDraftSave, deleteStatus = 200, confirm = () => { throw new Error("Navigation must not discard the draft."); } } = {}) {
  const states = [], refs = [], effects = [], events = new Map();
  const headerInputs = [], tableInputs = [];
  let stateCursor = 0, refCursor = 0, authChange, cleanup, headerDisabled = false;
  const requests = [];
  const document = { visibilityState: "visible",
    addEventListener: (name, callback) => events.set(name, callback),
    removeEventListener: name => events.delete(name) };
  const Component = load("app/driver/report/report.tsx", {
    react: { ...React,
      useState: initial => {
        const index = stateCursor++;
        if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
        return [states[index], value => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
      },
      useRef: initial => {
        const index = refCursor++;
        return refs[index] ??= { current: initial };
      },
      useEffect: effect => effects.push(effect),
    },
    "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/driver/orders": { createDriverRequestId: () => id }, "@/lib/driver/reports": reports,
    "@/lib/supabase/browser": { createClient: () => ({ auth: {
      getUser: async () => ({ data: { user: { id: user } }, error: null }),
      onAuthStateChange: callback => {
        authChange = callback;
        return { data: { subscription: { unsubscribe() {} } } };
      },
    } }) },
  }, {
    document, sessionStorage: storage, AbortController,
    window: { addEventListener: document.addEventListener, removeEventListener: document.removeEventListener, confirm },
    location: { replace() {} }, setInterval: () => 1, clearInterval() {},
    FormData: class {
      constructor(form) {
        const inputs = form === refs[1]?.current && headerDisabled ? [] : form.querySelectorAll();
        const values = new Map(inputs.map(input => [input.name, input.value]));
        this.get = name => values.get(name) ?? "";
      }
    },
    fetch: async (url, options) => {
      if (options?.method) requests.push({ url, options });
      if (options?.method === "DELETE" && url === "/api/driver/report-vehicle-drafts") {
        if (deleteStatus !== 200) return Response.json({ error: "线上草稿已变化，請刷新核对。" }, { status: deleteStatus });
        const target = JSON.parse(options.body).expected.draftId;
        cloudDrafts = cloudDrafts.filter(item => item.draftId !== target);
        return Response.json({ ok: true });
      }
      if (options?.method === "POST") {
        if (url === "/api/driver/report-vehicle-drafts") {
          if (disableHeaderAfterDraft) headerDisabled = true;
          if (beforeDraftSave) await beforeDraftSave();
          return Response.json({ draft: JSON.parse(options.body).draft });
        }
        if (createdReport && url === "/api/driver/report-vehicle-submit")
          return Response.json({ report: createdReport });
        return Response.json(status === 200 ? { report: { ...saved, version: saved.version + 1 } } : { error: "Save failed." }, { status });
      }
      if (url.startsWith("/api/driver/report-history?reportId=")) {
        const report = details.find(item => item.id === new URL(`https://driver.example${url}`).searchParams.get("reportId"));
        return Response.json(report ? { report } : { error: "Not found" }, { status: report ? 200 : 404 });
      }
      if (url.startsWith("/api/driver/report-history?month=")) {
        const month = new URL(`https://driver.example${url}`).searchParams.get("month");
        const reports = [...(savedReports ?? (saved ? [saved] : [])), ...details]
          .filter((item, index, list) => item.serviceDate.startsWith(`${month}-`) &&
            list.findIndex(other => other.id === item.id) === index)
          .map(({ id: reportId, serviceDate, returnedAt }) => ({ id: reportId, serviceDate, returnedAt }));
        return Response.json({ reports });
      }
      if (url.startsWith("/api/driver/report-defaults")) {
        const date = new URL(`https://driver.example${url}`).searchParams.get("date");
        return Response.json({ ...defaultsFixture, serviceDate: date });
      }
      if (url.startsWith("/api/driver/report-vehicle-options")) {
        const date = new URL(`https://driver.example${url}`).searchParams.get("date");
        return Response.json({ serviceDate: date, vehicles: [{ id, name: "Test", plate: "Linked plate" }], hasOrders });
      }
      if (url === "/api/driver/report-vehicle-drafts") return Response.json({
        drafts: cloudDrafts.map((draft, index) => draft.draftId ? draft : {
          ...draft, draftId: id.replace(/1$/, String(index + 2)), legacyBase: draft,
        }),
      });
      return Response.json({ reports: savedReports ?? (saved ? [saved] : []), depot: null, drafts: [] });
    },
  }).default;
  function render() {
    stateCursor = 0; refCursor = 0; effects.length = 0;
    const tree = Component({ initialReportId, initialDate });
    const checkoutInputs = () => tableInputs.filter(input => input.form.id === "report-checkout");
    refs[0].current = {
      querySelectorAll: selector => selector === "[data-manual-time]" ? [] : tableInputs,
      querySelector: selector => {
        const stopId = selector.match(/^form\[data-stop-id="([^"]+)"\]$/)?.[1];
        const formId = selector === "#report-checkout" ? "report-checkout" :
          selector === "form[data-departure]" ? "report-edit-departure" :
          selector === "form[data-return]" ? "report-edit-return" : stopId ? `report-stop-${stopId}` : null;
        if (formId) return {
          id: formId,
          querySelectorAll: () => tableInputs.filter(input => input.form.id === formId),
          querySelector: inputSelector => inputSelector === 'input[name="address"]'
            ? tableInputs.find(input => input.form.id === formId && input.name === "address") ?? null : null,
        };
        if (selector === 'input[form="report-checkout"][name="km"]')
          return checkoutInputs().find(input => input.name === "km") ?? null;
        if (selector === 'input[form="report-checkout"][name="departedAt"]')
          return checkoutInputs().find(input => input.name === "departedAt") ?? null;
        return null;
      },
    };
    refs[1].current = { querySelectorAll: () => headerInputs, reportValidity: () => true };
    effects[4]?.();
    return tree;
  }
  async function loadPage() {
    cleanup?.(); render(); cleanup = effects[0]();
    await new Promise(done => setImmediate(done));
    return render();
  }
  async function loadDefaults() {
    render(); effects[2](); effects[3]();
    await new Promise(done => setImmediate(done));
    return render();
  }
  function field(formId, name, value) {
    const inputs = formId === "report-header" ? headerInputs : tableInputs;
    const input = inputs.find(item => item.form.id === formId && item.name === name);
    if (input) input.value = value;
    else inputs.push({ form: { id: formId }, name, value });
  }
  async function edit() {
    const tree = render();
    walkElements(tree).find(node => node.props["aria-label"] === "日報基本信息").props.onInput();
    tree.props.onInput();
    await new Promise(done => setImmediate(done));
    return render();
  }
  async function selectReport(reportId) {
    const report = [...(savedReports ?? (saved ? [saved] : [])), ...details].find(item => item.id === reportId);
    if (!report) throw new Error(`Unknown test report: ${reportId}`);
    await selectDate(report.serviceDate);
  }
  async function selectDate(date) {
    const input = walkElements(render()).find(node => node.props.name === "serviceDate");
    await input.props.onChange({ target: { value: date } });
  }
  return { states, refs, storage, requests, field, edit, render, loadPage, loadDefaults, selectReport, selectDate,
    signOut: () => authChange("SIGNED_OUT"),
    visibility: value => { document.visibilityState = value; events.get("visibilitychange")(); },
    pageHide: () => events.get("pagehide")(),
  };
}

test("opening reports defaults to the latest report while keeping other history selectable by date", async () => {
  const h = draftHarness();
  let html = renderToStaticMarkup(await h.loadPage());
  assert.equal(h.states[1], fixture.id);
  assert.match(html, /value="Synthetic depot"/);
  assert.doesNotMatch(html, /日本時間/);
  await h.selectReport(id);
  html = renderToStaticMarkup(h.render());
  assert.match(html, /value="Synthetic depot"/);
  const reopened = draftHarness({ storage: h.storage });
  html = renderToStaticMarkup(await reopened.loadPage());
  assert.equal(reopened.states[1], fixture.id);
  assert.match(html, /value="Synthetic depot"/);
});

test("opening reports selects the latest service date even when another older report is unfinished", async () => {
  const active = { ...fixture, id: id.replace(/1$/, "2"), serviceDate: "2026-10-26",
    returnedAt: null, returnAddress: null, returnKm: null, departureAddress: "Active depot" };
  const h = draftHarness({ savedReports: [active, fixture] });
  let html = renderToStaticMarkup(await h.loadPage());
  assert.match(html, /value="Synthetic depot"/);
  assert.equal(h.states[1], fixture.id);
  h.visibility("hidden");
  h.visibility("visible");
  html = renderToStaticMarkup(await h.loadPage());
  assert.equal(h.states[1], fixture.id);
  assert.match(html, /value="Synthetic depot"/);
  const reopened = draftHarness({ savedReports: [active, fixture] });
  assert.match(renderToStaticMarkup(await reopened.loadPage()), /value="Synthetic depot"/);
});

test("date selection loads the matching report even when it is outside the recent report list", async () => {
  const old = { ...fixture, id: id.replace(/1$/, "2"), serviceDate: "2026-10-12",
    departedAt: "2026-10-12T09:00:00+09:00", departureAddress: "Older depot" };
  const h = draftHarness({ savedReports: [fixture], details: [old] });
  let html = renderToStaticMarkup(await h.loadPage());
  assert.equal(h.states[1], fixture.id);
  await h.selectDate(old.serviceDate);
  html = renderToStaticMarkup(h.render());
  assert.equal(h.states[1], old.id);
  assert.match(html, /value="2026-10-12"/);
  assert.match(html, /value="Older depot"/);
  assert.ok(h.states[0].reports.some(item => item.id === old.id));
});

test("date selection opens a new report when the selected date has no saved report", async () => {
  const h = draftHarness();
  await h.loadPage();
  await h.selectDate("2026-10-28");
  const html = renderToStaticMarkup(h.render());
  assert.equal(h.states[1], null);
  assert.equal(h.states[10], "2026-10-28");
  assert.match(html, /aria-label="日報保存和提交"/);
  assert.match(html, /name="serviceDate"[^>]*value="2026-10-28"/);
});

test("calendar date opens a new report even when an older report is unfinished", async () => {
  const date = "2026-10-25";
  const h = draftHarness({ saved: null, savedReports: [], initialDate: date });
  let html = renderToStaticMarkup(await h.loadPage());
  assert.equal(h.states[10], date);
  assert.equal(h.states[8], true);
  assert.match(html, new RegExp(`value="${date}"`));

  const active = { ...fixture, id: id.replace(/1$/, "2"), serviceDate: "2026-10-26",
    returnedAt: null, returnAddress: null, returnKm: null };
  const blocked = draftHarness({ saved: null, savedReports: [active], initialDate: date });
  html = renderToStaticMarkup(await blocked.loadPage());
  assert.equal(blocked.states[1], null);
  assert.equal(blocked.states[10], date);
  assert.match(html, /草稿（尚未提交）/);
});

test("new daily report defaults to garage and offers separate save and submit buttons", async () => {
  const h = draftHarness({ saved: null, savedReports: [] });
  const html = renderToStaticMarkup(await h.loadPage());
  assert.equal((html.match(/value="車庫"/g) ?? []).length, 2);
  assert.match(html, /aria-label="日報保存和提交"[\s\S]*?>保存草稿<\/button>[\s\S]*?>提交日报<\/button>/);
  assert.match(html, /aria-label="追加空白经由地"/);
  assert.doesNotMatch(html, /保存開始地点/);
});

test("cloud draft schema is strict and preserves linked report version and stop IDs", () => {
  const cloudDraft = {
    reportId: id, version: 3, serviceDate: fixture.serviceDate, assignment: "",
    fields: { "report-edit-return/address": "車庫" }, stopIds: [id],
  };
  assert.deepEqual(JSON.parse(JSON.stringify(reportDrafts.reportCloudDraftSchema.parse(cloudDraft))), cloudDraft);
  assert.equal(reportDrafts.reportCloudDraftSchema.safeParse({ ...cloudDraft, starting: false }).success, false);
  assert.equal(reportDrafts.reportCloudDraftSchema.safeParse({ ...cloudDraft, stopIds: ["invalid"] }).success, false);
  const migration = readFileSync(new URL("../supabase/migrations/20261215000000_driver_report_cloud_drafts.sql", import.meta.url), "utf8");
  assert.match(migration, /driver_report_draft_save/);
  assert.match(migration, /driver_report_draft_delete/);
  assert.match(migration, /clear_driver_report_draft_on_return/);
});

test("cloud draft migration scopes draft saves and removes linked drafts after return", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role authenticated;
      create role anon;
      create schema auth;
      create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      create table public.drivers(id uuid, region_id uuid, primary key(id, region_id));
      create function public.driver_identity() returns table(driver_id uuid, region_id uuid)
        language sql stable as $$
          select current_setting('app.driver_id')::uuid, current_setting('app.region_id')::uuid
        $$;
      create table public.driver_daily_reports(
        id uuid primary key, driver_id uuid not null, region_id uuid not null, service_date date not null,
        version bigint not null, returned_at timestamptz,
        foreign key(driver_id, region_id) references public.drivers(id, region_id)
      );
    `);
    await db.exec(readFileSync(new URL("../supabase/migrations/20261215000000_driver_report_cloud_drafts.sql", import.meta.url), "utf8"));
    const regionId = id.replace(/1$/, "9");
    await db.query("insert into auth.users(id) values ($1)", [id]);
    await db.query("insert into public.drivers(id, region_id) values ($1, $2)", [id, regionId]);
    await db.query("select set_config('app.driver_id', $1, false), set_config('app.region_id', $2, false), set_config('request.jwt.claim.sub', $1, false)", [id, regionId]);
    const date = fixture.serviceDate;
    await db.query("select public.driver_report_draft_save($1, null, 0, '', '{\"address\":\"partial\"}'::jsonb, '[]'::jsonb)", [date]);
    const draftId = id.replace(/1$/, "8");
    await db.query("insert into public.driver_daily_reports(id, driver_id, region_id, service_date, version) values ($1,$2,$3,$4,1)",
      [draftId, id, regionId, date]);
    await db.query("select public.driver_report_draft_save($1, $2, 1, '', '{}'::jsonb, '[]'::jsonb)", [date, draftId]);
    assert.equal((await db.query("select jsonb_array_length(public.driver_report_drafts()) as count")).rows[0].count, 1);
    await assert.rejects(db.query("select public.driver_report_draft_save($1, $2, 2, '', '{}'::jsonb, '[]'::jsonb)", [date, draftId]),
      error => error.code === "40001");
    await db.query("update public.driver_daily_reports set returned_at=now() where id=$1", [draftId]);
    assert.equal((await db.query("select jsonb_array_length(public.driver_report_drafts()) as count")).rows[0].count, 0);
    await db.query("select public.driver_report_draft_delete($1)", [date]);
  } finally {
    await db.close();
  }
});

test("vehicle draft storage preserves old drafts and isolates same-day drafts and concurrent edits", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role authenticated;
      create role anon;
      create schema auth;
      create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      create table public.drivers(id uuid, region_id uuid, primary key(id, region_id));
      create table public.vehicles(id uuid primary key,region_id uuid,name text,plate text,status text);
      create table public.driver_auth_links(user_id uuid,driver_id uuid,region_id uuid,status text);
      create table public.driver_report_events(report_id uuid,actor_user_id uuid,request_id uuid,
        command jsonb,before_data jsonb,after_data jsonb);
      create function public.driver_identity() returns table(driver_id uuid, region_id uuid)
        language sql stable as $$
          select current_setting('app.driver_id')::uuid, current_setting('app.region_id')::uuid
        $$;
      create table public.driver_daily_reports(
        id uuid primary key default gen_random_uuid(), driver_id uuid not null, region_id uuid not null, service_date date not null,
        version bigint not null default 1, returned_at timestamptz, updated_at timestamptz default now(),
        header jsonb not null default '{}'::jsonb,
        departed_at timestamptz,departure_address text,departure_km numeric,return_address text,return_km numeric,
        stops jsonb default '[]'::jsonb,rests jsonb default '[]'::jsonb,created_by uuid,updated_by uuid,
        foreign key(driver_id, region_id) references public.drivers(id, region_id)
      );
      create function public.driver_orders(date,uuid) returns setof integer language sql as $$
        select 1 where current_setting('app.orders',true)='assigned'
      $$;
      create function public.driver_historical_orders_v2(date) returns setof integer language sql as $$
        select 1 where current_setting('app.orders',true)='historical'
      $$;
      create function public.validate_driver_report(r public.driver_daily_reports) returns void language plpgsql as $$
        begin if r.return_km<r.departure_km then raise exception 'Odometer out of order' using errcode='22023'; end if; end
      $$;
      create function public.linked_report_header(r public.driver_daily_reports) returns jsonb language sql as $$
        select case when r.header->>'assignmentId' is not null
          then r.header||jsonb_build_object('vehicleNumber','B') else r.header end
      $$;
      create function public.apply_driver_report_header_fields(r public.driver_daily_reports,h jsonb,stamp timestamptz)
        returns public.driver_daily_reports language plpgsql as $$
          begin r.service_date:=(h->>'serviceDate')::date; r.header:=h-'serviceDate'; return r; end
        $$;
      create function public.report_order_options(r public.driver_daily_reports) returns jsonb
        language sql as $$ select '[]'::jsonb $$;
      create function public.driver_report_projection(r public.driver_daily_reports) returns jsonb language sql as $$
        select jsonb_build_object('id',r.id,'version',r.version,'header',public.linked_report_header(r),'orderOptions',public.report_order_options(r))
      $$;
      create function public.staff_operation_report_command(command jsonb) returns jsonb language sql as $$
        select to_jsonb(array['orderOptions','departureAddress','departureKm','returnedAt'])
      $$;
      create function public.driver_report_draft_save_checked(date,uuid,bigint,text,jsonb,jsonb,jsonb)
        returns jsonb language sql as $$ select null::jsonb $$;
      create function public.driver_report_submit_complete(uuid,bigint,uuid,date,jsonb,jsonb)
        returns jsonb language sql as $$ select null::jsonb $$;
      create function public.driver_report_command(uuid,bigint,uuid,text,jsonb)
        returns jsonb language sql as $$ select null::jsonb $$;
    `);
    await db.exec(readFileSync(new URL("../supabase/migrations/20261215000000_driver_report_cloud_drafts.sql", import.meta.url), "utf8"));
    const regionId = id.replace(/1$/, "9");
    const secondDriver = id.replace(/1$/, "3");
    await db.query("insert into auth.users(id) values ($1),($2)", [id, secondDriver]);
    await db.query("insert into public.drivers(id,region_id) values ($1,$3),($2,$3)", [id, secondDriver, regionId]);
    await db.query("insert into public.driver_auth_links(user_id,driver_id,region_id,status) values ($1,$1,$3,'active'),($2,$2,$3,'active')", [id, secondDriver, regionId]);
    await db.query(`insert into public.vehicles(id,region_id,name,plate,status) values
      ($1,$3,'Active','A','运营中'),($2,$3,'Inactive','B','停运中'),
      ($4,$5,'Other region','C','运营中')`, [id, secondDriver, regionId, id.replace(/1$/, "4"), id.replace(/1$/, "5")]);
    await db.query("select set_config('app.driver_id',$1,false),set_config('app.region_id',$2,false),set_config('request.jwt.claim.sub',$1,false)", [id, regionId]);
    await db.query("select public.driver_report_draft_save($1,null,0,'','{\"address\":\"legacy\"}','[]')", [fixture.serviceDate]);
    await db.query(`insert into public.driver_report_drafts(driver_id,region_id,service_date,updated_by)
      values ($1,$2,$3,$1)`, [secondDriver, regionId, fixture.serviceDate]);
    const linkedReport = id.replace(/1$/, "6");
    const duplicateOne = id.replace(/1$/, "7");
    const duplicateTwo = id.replace(/1$/, "8");
    await db.query(`insert into public.driver_daily_reports(id,driver_id,region_id,service_date,version,header)
      values ($1,$4,$5,$6,1,jsonb_build_object('assignmentId',$4::uuid::text,'vehicleNumber','stale')),
       ($2,$4,$5,$6,1,'{"vehicleNumber":"A"}'),($3,$4,$5,$6,1,'{"vehicleNumber":"A"}')`,
    [linkedReport, duplicateOne, duplicateTwo, id, regionId, fixture.serviceDate]);
    await db.exec(readFileSync(new URL("../supabase/migrations/20270116000000_driver_report_vehicle_drafts.sql", import.meta.url), "utf8"));
    const vehicles = (await db.query("select public.driver_report_vehicles() as vehicles")).rows[0].vehicles;
    assert.deepEqual(vehicles, [{ id, name: "Active", plate: "A" }]);
    const rows = (await db.query("select id,header,vehicle_id,version from public.driver_daily_reports order by id")).rows;
    const linked = rows.find(row => row.id === linkedReport);
    assert.equal(linked.header.vehicleNumber, "B");
    assert.equal(linked.header.assignmentId, null);
    assert.equal(linked.vehicle_id, secondDriver);
    assert.equal(Number(linked.version), 2);
    assert.equal(rows.find(row => row.id === duplicateOne).vehicle_id, null);
    assert.equal(rows.find(row => row.id === duplicateTwo).vehicle_id, null);
    const backup = (await db.query("select original_report,displayed_header from public.driver_report_vehicle_migration_backup where report_id=$1", [linkedReport])).rows[0];
    assert.equal(backup.original_report.header.vehicleNumber, "stale");
    assert.equal(backup.displayed_header.vehicleNumber, "B");
    const insertReport = `insert into public.driver_daily_reports
      (id,driver_id,region_id,service_date,version,header,vehicle_id)
      values ($1,$2,$3,$4,1,jsonb_build_object('vehicleNumber',$5::text),$6)`;
    await assert.rejects(db.query(insertReport, [id.replace(/1$/, "4"), id, regionId, fixture.serviceDate, "A", id]),
      error => error.code === "23505");
    await assert.rejects(db.query(insertReport, [id.replace(/1$/, "4"), id, regionId, fixture.serviceDate, "B", secondDriver]),
      error => error.code === "PVS04");
    await db.query("update public.driver_daily_reports set header=header||'{\"driverName\":\"Edited\"}' where id=$1", [duplicateOne]);
    await db.query("update public.driver_daily_reports set header=header||'{\"driverName\":\"Edited\"}' where id=$1", [linkedReport]);
    await db.query(insertReport, [id.replace(/1$/, "4"), id, regionId, "2026-10-28", "A", id]);
    await assert.rejects(db.query("update public.driver_daily_reports set service_date=$1 where id=$2",
      [fixture.serviceDate, id.replace(/1$/, "4")]), error => error.code === "23505");
    await assert.rejects(db.query("update public.driver_daily_reports set header=jsonb_build_object('vehicleNumber','B') where id=$1",
      [id.replace(/1$/, "4")]), error => error.code === "PVS04");
    await assert.rejects(db.query("select public.driver_report_draft_delete($1)", [fixture.serviceDate]),
      error => error.code === "PVS03");
    await db.query("delete from public.drivers where id=$1 and region_id=$2", [secondDriver, regionId]);
    assert.equal((await db.query("select count(*)::int as count from public.driver_report_drafts where driver_id=$1", [secondDriver])).rows[0].count, 0);
    const migrated = (await db.query("select public.driver_report_vehicle_drafts() as drafts")).rows[0].drafts;
    assert.equal(migrated.length, 1);
    assert.equal(migrated[0].fields.address, "legacy");
    const secondId = id.replace(/1$/, "2");
    const save = "select public.driver_report_vehicle_draft_save($1,$2,null,0,'',$3::jsonb,'[]',$4::jsonb) as draft";
    const second = (await db.query(save, [secondId, fixture.serviceDate, '{"address":"second"}', null])).rows[0].draft;
    assert.equal((await db.query("select jsonb_array_length(public.driver_report_vehicle_drafts()) as count")).rows[0].count, 2);
    await assert.rejects(db.query(save, [secondId, fixture.serviceDate, '{"address":"overwrite"}', null]),
      error => error.code === "40001");
    await db.query("select public.driver_report_vehicle_draft_delete($1,$2::jsonb)", [secondId, JSON.stringify(second)]);
    const remaining = (await db.query("select public.driver_report_vehicle_drafts() as drafts")).rows[0].drafts;
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].draftId, migrated[0].draftId);
    const firstDraftId = id.replace(/1$/, "a");
    const nextDraftId = id.replace(/1$/, "b");
    const thirdDraftId = id.replace(/1$/, "c");
    const secondVehicle = id.replace(/1$/, "d");
    const requestId = id.replace(/1$/, "e");
    const day = "2026-10-29";
    await db.query("insert into public.vehicles values ($1,$2,'Second active','C','运营中')", [secondVehicle, regionId]);
    const firstDraft = (await db.query(save, [firstDraftId, day, '{"address":"first"}', null])).rows[0].draft;
    const nextDraft = (await db.query(save, [nextDraftId, day, '{"address":"next"}', null])).rows[0].draft;
    const payload = {
      header: { serviceDate: day, vehicleNumber: "A", driverName: "Driver", passengerCount: null },
      departure: { address: "Start", km: 100, departedAt: `${day}T09:00:00+09:00` },
      return: { address: "Finish", km: 120, returnedAt: `${day}T18:00:00+09:00` },
      stops: [],
    };
    const submit = "select public.driver_report_vehicle_submit(null,0,$1,$2,$3,$4,$5::jsonb,$6::jsonb) as report";
    const args = [requestId, firstDraftId, id, false, JSON.stringify(firstDraft), JSON.stringify(payload)];
    await assert.rejects(db.query(submit, args), error => error.code === "PVS05");
    const badPayload = { ...payload, return: { ...payload.return, km: 90 } };
    await assert.rejects(db.query(submit, [requestId, firstDraftId, id, true, JSON.stringify(firstDraft), JSON.stringify(badPayload)]),
      error => error.code === "22023");
    assert.equal((await db.query("select count(*)::int as count from public.driver_daily_reports where service_date=$1", [day])).rows[0].count, 0);
    const firstResult = (await db.query(submit, [requestId, firstDraftId, id, true, JSON.stringify(firstDraft), JSON.stringify(payload)])).rows[0].report;
    const retried = (await db.query(submit, [requestId, firstDraftId, id, true, JSON.stringify(firstDraft), JSON.stringify(payload)])).rows[0].report;
    assert.equal(retried.id, firstResult.id);
    await db.query("select set_config('app.orders','historical',false)");
    const nextPayload = { ...payload, header: { ...payload.header, vehicleNumber: "C" } };
    const nextResult = (await db.query(submit, [id.replace(/1$/, "f"), nextDraftId, secondVehicle, false,
      JSON.stringify(nextDraft), JSON.stringify(nextPayload)])).rows[0].report;
    assert.notEqual(nextResult.id, firstResult.id);
    const thirdDraft = (await db.query(save, [thirdDraftId, day, '{"address":"third"}', null])).rows[0].draft;
    await assert.rejects(db.query(submit, [id.replace(/1$/, "0"), thirdDraftId, id, false,
      JSON.stringify(thirdDraft), JSON.stringify(payload)]), error => error.code === "23505");
    const afterSubmit = (await db.query("select public.driver_report_vehicle_drafts() as drafts")).rows[0].drafts;
    assert.ok(afterSubmit.some(item => item.draftId === thirdDraftId));
    assert.ok(afterSubmit.some(item => item.draftId === migrated[0].draftId));
    assert.equal(afterSubmit.some(item => item.draftId === firstDraftId || item.draftId === nextDraftId), false);
    await db.query("select set_config('app.driver_id',$1,false),set_config('request.jwt.claim.sub',$1,false)", [secondDriver]);
    assert.equal((await db.query("select jsonb_array_length(public.driver_report_vehicle_drafts()) as count")).rows[0].count, 0);
    await assert.rejects(db.query(save, [migrated[0].draftId, fixture.serviceDate, '{}', null]),
      error => error.code === "42501");
  } finally {
    await db.close();
  }
});

test("vehicle options count historical orders and fail closed when any lookup fails", async () => {
  for (const mode of ["none", "assigned", "historical", "failure", "wrong-date"]) {
    const route = load("app/api/driver/report-vehicle-options/route.ts", {
      "@/lib/api-response": { jsonResponse },
      "@/lib/driver/reports": reports,
      "@/lib/driver/authorization": { requireDriver: async () => ({
        supabase: { rpc: async name => {
          if (mode === "failure" && name === "driver_historical_orders_v2")
            return { data: null, error: { code: "test" } };
          if (name === "driver_report_vehicles") return { data: [{ id, name: "Vehicle", plate: "A" }], error: null };
          const present = name === "driver_orders" ? mode === "assigned" : mode === "historical" || mode === "wrong-date";
          return { data: present ? [{ order_id: id, service_date: mode === "wrong-date" ? "2026-10-28" : fixture.serviceDate }] : [], error: null };
        } },
      }) },
    });
    const response = await route.GET(new Request(`http://localhost/api/driver/report-vehicle-options?date=${fixture.serviceDate}`));
    if (mode === "failure" || mode === "wrong-date") assert.ok(response.status >= 500);
    else {
      assert.equal(response.status, 200);
      assert.equal((await response.json()).hasOrders, mode !== "none");
    }
  }
});

test("vehicle draft API requires the matching snapshot and reports save conflicts", async () => {
  const draft = { draftId: id, reportId: null, version: 0, serviceDate: fixture.serviceDate,
    assignment: "", fields: {}, stopIds: [] };
  const calls = [];
  const route = load("app/api/driver/report-vehicle-drafts/route.ts", {
    "@/lib/api-response": { jsonResponse },
    "@/lib/driver/authorization": { requireDriver: async () => ({
      supabase: { rpc: async (name, args) => {
        calls.push({ name, args });
        return { data: null, error: { code: "40001" } };
      } },
    }) },
    "@/lib/driver/assignment-action": { isDriverActionOrigin: () => true },
    "@/lib/driver/test-runtime": { isDriverPwaTestMode: () => true },
    "@/lib/driver/report-draft": reportDrafts,
  });
  const request = body => new Request("http://localhost/api/driver/report-vehicle-drafts", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal((await route.POST(request({ draft, expected: { ...draft, draftId: id.replace(/1$/, "2") } }))).status, 400);
  assert.equal(calls.length, 0);
  const response = await route.POST(request({ draft, expected: draft }));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /本机内容仍然保留/);
  assert.equal(calls[0].args.target_draft, draft.draftId);
  assert.equal(calls[0].args.expected_draft.draftId, draft.draftId);
});

test("vehicle submission reports no-order confirmation and rejects new reports without a vehicle", async () => {
  const draft = { draftId: id, reportId: null, version: 0, serviceDate: fixture.serviceDate,
    assignment: "", fields: {}, stopIds: [] };
  const command = {
    reportId: null, expectedVersion: 0, requestId: id, draft, vehicleId: id, confirmNoOrders: false,
    payload: {
      header: { serviceDate: fixture.serviceDate, vehicleNumber: "A", driverName: "Driver", passengerCount: null },
      departure: { address: "Start", km: 100, departedAt: fixture.departedAt },
      return: { address: "Finish", km: 120, returnedAt: fixture.returnedAt }, stops: [],
    },
  };
  let calls = 0;
  const route = load("app/api/driver/report-vehicle-submit/route.ts", {
    "@/lib/api-response": { jsonResponse },
    "@/lib/driver/reports": reports,
    "@/lib/driver/authorization": { requireDriver: async () => ({
      supabase: { rpc: async () => { calls++; return { data: null, error: { code: "PVS05" } }; } },
    }) },
    "@/lib/driver/assignment-action": { isDriverActionOrigin: () => true },
    "@/lib/driver/test-runtime": { isDriverPwaTestMode: () => true },
  });
  const request = body => new Request("http://localhost/api/driver/report-vehicle-submit", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal((await route.POST(request({ ...command, vehicleId: null }))).status, 400);
  assert.equal(calls, 0);
  const response = await route.POST(request(command));
  assert.equal(response.status, 409);
  assert.equal((await response.json()).needsOrderConfirmation, true);
});

test("switching between same-day drafts preserves the current draft and its fields", async () => {
  const firstId = id.replace(/1$/, "2");
  const secondId = id.replace(/1$/, "3");
  const base = { reportId: null, version: 0, serviceDate: fixture.serviceDate, assignment: "", stopIds: [] };
  const h = draftHarness({ saved: null, initialDate: fixture.serviceDate, cloudDrafts: [
    { ...base, draftId: firstId, fields: { "report-checkout/address": "First" } },
    { ...base, draftId: secondId, fields: { "report-checkout/address": "Second" } },
  ] });
  let html = renderToStaticMarkup(await h.loadPage());
  assert.match(html, /value="First"/);
  h.field("report-checkout", "address", "First updated");
  h.field("report-checkout", "km", "123");
  await h.edit();
  const select = walkElements(h.render()).find(node => node.type === "button" &&
    node.props["aria-label"]?.startsWith("草稿 2"));
  select.props.onClick();
  await new Promise(done => setImmediate(done));
  html = renderToStaticMarkup(h.render());
  assert.match(html, /value="Second"/);
  const saved = h.requests.find(request => request.url === "/api/driver/report-vehicle-drafts");
  const body = JSON.parse(saved.options.body);
  assert.equal(body.draft.draftId, firstId);
  assert.equal(body.draft.fields["report-checkout/address"], "First updated");
  assert.equal(reportDrafts.readReportDraft(h.storage, id, firstId).fields["report-checkout/km"], "123");
});

test("mobile vehicle picker selects explicitly and keeps its value in the draft", async () => {
  const h = draftHarness({ saved: null, initialDate: fixture.serviceDate });
  await h.loadPage();
  await h.loadDefaults();
  let trigger = walkElements(h.render()).find(node => node.props["aria-label"] === "車両番号");
  assert.equal(trigger.props["aria-expanded"], false);
  trigger.props.onClick();
  const options = walkElements(h.render()).filter(node => node.props.role === "option");
  assert.equal(options.length, 2);
  options.find(node => React.isValidElement(node.props.children?.[0]) &&
    node.props.children[0].props.children === "Linked plate").props.onClick();
  trigger = walkElements(h.render()).find(node => node.props["aria-label"] === "車両番号");
  assert.equal(trigger.props["aria-expanded"], false);
  assert.equal(walkElements(h.render()).find(node => node.props.name === "vehicleId").props.value, id);
  h.field("report-checkout", "address", "Test");
  await h.edit();
  assert.equal(reportDrafts.readReportDrafts(h.storage, id)[0].draft.fields["report-header/vehicleId"], id);
});

test("draft selection is marked and deleting a non-current cloud and local draft preserves the current one", async () => {
  const firstId = id.replace(/1$/, "2"), secondId = id.replace(/1$/, "3");
  const base = { reportId: null, version: 0, serviceDate: fixture.serviceDate, assignment: "", stopIds: [] };
  const h = draftHarness({ saved: null, initialDate: fixture.serviceDate, confirm: () => true, cloudDrafts: [
    { ...base, draftId: firstId, fields: { "report-checkout/address": "First" } },
    { ...base, draftId: secondId, fields: { "report-checkout/address": "Second" } },
  ] });
  await h.loadPage();
  const choices = () => walkElements(h.render()).filter(node => node.props["aria-label"]?.startsWith("草稿 "));
  assert.equal(choices()[0].props["aria-current"], "true");
  assert.equal(choices()[1].props["aria-current"], undefined);
  const second = { ...base, draftId: secondId, starting: true, fields: {} };
  reportDrafts.writeReportDraft(h.storage, id, second, secondId);
  const remove = walkElements(h.render()).find(node => node.props["aria-label"] === "删除草稿 2");
  await remove.props.onClick();
  await new Promise(done => setImmediate(done));
  assert.equal(reportDrafts.readReportDraft(h.storage, id, secondId), null);
  assert.equal(JSON.parse(h.requests.find(request => request.options.method === "DELETE").options.body).expected.draftId, secondId);
  assert.equal(h.states[1], null);
  assert.equal(choices().length, 1);
});

test("deleting a linked modification draft keeps its submitted report and restores its vehicle", async () => {
  const draftId = id.replace(/1$/, "4");
  const base = { reportId: id, version: 1, serviceDate: fixture.serviceDate, assignment: "", stopIds: [] };
  const h = draftHarness({ initialReportId: id, initialDate: fixture.serviceDate, details: [fixture], confirm: () => true, cloudDrafts: [
    { ...base, draftId, fields: { "report-header/vehicleId": id } },
  ] });
  await h.loadPage();
  assert.equal(h.states[1], id);
  const remove = walkElements(h.render()).find(node => node.props["aria-label"] === "删除草稿 1");
  assert.ok(remove, renderToStaticMarkup(h.render()));
  await remove.props.onClick();
  await new Promise(done => setImmediate(done));
  assert.equal(h.states[1], id);
  assert.match(renderToStaticMarkup(h.render()), /已提交 ·/);
  assert.equal(h.requests.filter(request => request.options.method === "DELETE").length, 1);
});

test("a conflicting cloud deletion leaves the local draft and selected state intact", async () => {
  const draftId = id.replace(/1$/, "5");
  const base = { reportId: null, version: 0, serviceDate: fixture.serviceDate, assignment: "", stopIds: [] };
  const h = draftHarness({ saved: null, initialDate: fixture.serviceDate, confirm: () => true, deleteStatus: 409,
    cloudDrafts: [{ ...base, draftId, fields: { "report-checkout/address": "Keep" } }] });
  await h.loadPage();
  const local = { ...base, draftId, starting: true, fields: { "report-checkout/address": "Keep" } };
  reportDrafts.writeReportDraft(h.storage, id, local, draftId);
  await walkElements(h.render()).find(node => node.props["aria-label"] === "删除草稿 1").props.onClick();
  await new Promise(done => setImmediate(done));
  assert.equal(reportDrafts.readReportDraft(h.storage, id, draftId).fields["report-checkout/address"], "Keep");
  assert.match(renderToStaticMarkup(h.render()), /线上草稿已变化/);
});

test("returning to the page preserves a clean selected date and does not unmount the report", async () => {
  const h = draftHarness({ saved: null, initialDate: fixture.serviceDate });
  await h.loadPage();
  await h.selectDate("2026-10-28");
  h.render();
  h.visibility("hidden");
  h.visibility("visible");
  assert.equal(h.states[10], "2026-10-28");
  assert.notEqual(h.states[0], null);
  await h.loadPage();
  assert.equal(h.states[10], "2026-10-28");
  assert.match(renderToStaticMarkup(h.render()), /value="2026-10-28"/);
});

test("editing during an asynchronous draft save blocks switching and preserves the latest fields", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const firstId = id.replace(/1$/, "2");
  const secondId = id.replace(/1$/, "3");
  const base = { reportId: null, version: 0, serviceDate: fixture.serviceDate, assignment: "", stopIds: [] };
  const h = draftHarness({ saved: null, initialDate: fixture.serviceDate, beforeDraftSave: () => pending,
    cloudDrafts: [
      { ...base, draftId: firstId, fields: { "report-checkout/address": "First" } },
      { ...base, draftId: secondId, fields: { "report-checkout/address": "Second" } },
    ] });
  await h.loadPage();
  h.field("report-checkout", "address", "Before save");
  await h.edit();
  const select = walkElements(h.render()).find(node => node.type === "button" &&
    node.props["aria-label"]?.startsWith("草稿 2"));
  select.props.onClick();
  h.field("report-checkout", "address", "Edited during save");
  release();
  await new Promise(done => setImmediate(done));
  assert.match(renderToStaticMarkup(h.render()), /保存期间内容发生变化/);
  assert.equal(reportDrafts.readReportDraft(h.storage, id, firstId).fields["report-checkout/address"], "Edited during save");
  assert.ok(walkElements(h.render()).some(node => node.type === "button" &&
    node.props["aria-label"]?.startsWith("草稿 2")));
});

test("changing the date does not mistake the controlled date reset for a concurrent edit", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const h = draftHarness({ saved: null, initialDate: fixture.serviceDate, beforeDraftSave: () => pending });
  await h.loadPage();
  h.field("report-checkout", "address", "Keep this draft");
  await h.edit();
  const nextDate = "2026-10-29";
  h.field("report-header", "serviceDate", nextDate);
  const switching = h.selectDate(nextDate);
  h.field("report-header", "serviceDate", fixture.serviceDate);
  release();
  await switching;
  const html = renderToStaticMarkup(h.render());
  assert.doesNotMatch(html, /保存期间内容发生变化/);
  assert.match(html, /value="2026-10-29"/);
  assert.equal(reportDrafts.readReportDrafts(h.storage, id)[0].draft.fields["report-checkout/address"], "Keep this draft");
});

test("editing during an asynchronous explicit draft save retains the newer local changes", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const h = draftHarness({ saved: null, initialDate: fixture.serviceDate, beforeDraftSave: () => pending });
  await h.loadPage();
  h.field("report-checkout", "address", "Before save");
  await h.edit();
  const button = walkElements(h.render()).find(node => node.type === "button" && node.props.children === "保存草稿");
  button.props.onClick();
  const pendingButtons = walkElements(h.render()).filter(node => node.type === "button");
  assert.equal(pendingButtons.find(node => node.props.children === "刷新日報").props.disabled, true);
  assert.equal(pendingButtons.find(node => node.props.children === "＋ 新建日报").props.disabled, true);
  h.field("report-checkout", "address", "Edited during save");
  release();
  await new Promise(done => setImmediate(done));
  assert.match(renderToStaticMarkup(h.render()), /保存期间内容发生变化/);
  assert.equal(reportDrafts.readReportDrafts(h.storage, id)[0].draft.fields["report-checkout/address"], "Edited during save");
});

test("an outdated linked draft does not block access to the day's reports", async () => {
  const draftId = id.replace(/1$/, "2");
  const h = draftHarness({ cloudDrafts: [{
    draftId, reportId: fixture.id, version: fixture.version + 1, serviceDate: fixture.serviceDate,
    assignment: "", fields: { "report-header/driverName": "Preserve draft" }, stopIds: [],
  }] });
  const html = renderToStaticMarkup(await h.loadPage());
  assert.match(html, /草稿对应的日报已变化/);
  assert.match(html, /value="Synthetic depot"/);
  assert.equal(h.states[1], fixture.id);
  assert.equal(h.requests.length, 0);
});

test("sign-out clears all locally stored vehicle drafts without touching unrelated data", async () => {
  const h = draftHarness({ saved: null, initialDate: fixture.serviceDate });
  await h.loadPage();
  h.field("report-checkout", "address", "Private draft");
  await h.edit();
  h.storage.setItem("unrelated", "retain");
  assert.equal(reportDrafts.readReportDrafts(h.storage, id).length, 1);
  h.signOut();
  assert.equal(reportDrafts.readReportDrafts(h.storage, id).length, 0);
  assert.equal(h.storage.getItem("unrelated"), "retain");
});

test("cancelling the no-order warning preserves the draft without submitting", async () => {
  let confirmations = 0;
  const h = draftHarness({ saved: null, initialDate: fixture.serviceDate, hasOrders: false,
    confirm: () => { confirmations++; return false; } });
  await h.loadPage();
  await h.loadDefaults();
  h.field("report-header", "serviceDate", fixture.serviceDate);
  h.field("report-header", "vehicleId", id);
  h.field("report-header", "driverName", "Driver");
  h.field("report-header", "passengerCount", "");
  h.field("report-checkout", "address", "Start");
  h.field("report-checkout", "km", "100");
  h.field("report-checkout", "departedAt", "09:00");
  h.field("report-edit-return", "address", "Finish");
  h.field("report-edit-return", "km", "120");
  h.field("report-edit-return", "returnedAt", "18:00");
  await h.edit();
  const button = walkElements(h.render()).find(node => node.type === "button" && node.props.children === "提交日报");
  button.props.onClick();
  await new Promise(done => setImmediate(done));
  assert.equal(confirmations, 1, renderToStaticMarkup(h.render()));
  assert.equal(h.requests.some(request => request.url === "/api/driver/report-vehicle-submit"), false);
  const saved = h.requests.find(request => request.url === "/api/driver/report-vehicle-drafts");
  assert.equal(JSON.parse(saved.options.body).draft.fields["report-checkout/km"], "100");
  assert.equal(reportDrafts.readReportDrafts(h.storage, id)[0].draft.fields["report-edit-return/km"], "120");
});

test("confirming a no-order report submits the selected vehicle without linking an order", async () => {
  const createdReport = { ...fixture, vehicleId: id,
    header: { vehicleNumber: "Linked plate", driverName: "Driver", passengerCount: null } };
  const h = draftHarness({ saved: null, initialDate: fixture.serviceDate, hasOrders: false,
    confirm: () => true, createdReport });
  await h.loadPage();
  await h.loadDefaults();
  for (const [form, name, value] of [
    ["report-header", "serviceDate", fixture.serviceDate], ["report-header", "vehicleId", id],
    ["report-header", "driverName", "Driver"], ["report-header", "passengerCount", ""],
    ["report-checkout", "address", "Start"], ["report-checkout", "km", "100"],
    ["report-checkout", "departedAt", "09:00"], ["report-edit-return", "address", "Finish"],
    ["report-edit-return", "km", "120"], ["report-edit-return", "returnedAt", "18:00"],
  ]) h.field(form, name, value);
  await h.edit();
  const button = walkElements(h.render()).find(node => node.type === "button" && node.props.children === "提交日报");
  button.props.onClick();
  await new Promise(done => setImmediate(done));
  const request = h.requests.find(item => item.url === "/api/driver/report-vehicle-submit");
  assert.ok(request);
  const command = JSON.parse(request.options.body);
  assert.equal(command.confirmNoOrders, true);
  assert.equal(command.vehicleId, id);
  assert.equal(command.payload.header.vehicleNumber, "Linked plate");
  assert.equal(Object.hasOwn(command.payload.header, "assignmentId"), false);
  assert.equal(reportDrafts.readReportDrafts(h.storage, id).length, 0);
});

test("new daily report restores an incomplete cloud draft on another device", async () => {
  const date = "2026-10-25";
  const stopId = id.replace(/1$/, "2");
  const h = draftHarness({ saved: null, savedReports: [], initialDate: date, cloudDrafts: [{
    reportId: null, version: 0, serviceDate: date, assignment: "",
    fields: { "report-checkout/address": "Online depot", "report-edit-return/address": "Online return",
      [`report-stop-${stopId}/address`]: "Online stop" }, stopIds: [stopId],
  }] });
  const html = renderToStaticMarkup(await h.loadPage());
  assert.match(html, /已恢复线上未完成日报/);
  assert.match(html, /value="Online depot"/);
  assert.match(html, /value="Online return"/);
  assert.match(html, /value="Online stop"/);
});

test("legacy unlinked cloud draft remains separate from an existing same-day report", async () => {
  const cloud = { reportId: null, version: 0, serviceDate: fixture.serviceDate, assignment: "",
    fields: { "report-checkout/address": "Restored hotel", "report-checkout/km": "100",
      "report-checkout/departedAt": "23:00" }, stopIds: [] };
  const h = draftHarness({ saved: fixture, cloudDrafts: [cloud] });
  const html = renderToStaticMarkup(await h.loadPage());
  assert.equal(h.states[1], null);
  assert.match(html, /value="Restored hotel"/);
  h.field("report-checkout", "address", "Restored hotel");
  walkElements(h.render()).find(node => node.type === "button" && node.props.children === "保存草稿").props.onClick();
  await new Promise(done => setImmediate(done));
  const body = JSON.parse(h.requests[0].options.body);
  assert.equal(body.draft.reportId, null);
  assert.equal(body.draft.fields["report-checkout/address"], "Restored hotel");
  assert.equal(body.expected.reportId, null);
});

test("legacy unlinked draft preserves its assignment even without other fields", async () => {
  const assignment = defaultsFixture.orders[1].assignmentId;
  const cloud = { reportId: null, version: 0, serviceDate: fixture.serviceDate, assignment,
    fields: {}, stopIds: [] };
  const h = draftHarness({ saved: fixture, cloudDrafts: [cloud] });
  await h.loadPage();
  assert.equal(h.states[14].assignment, assignment);
});

test("saving an incomplete new report persists the cloud draft without creating a formal report", async () => {
  const h = draftHarness({ saved: null, savedReports: [] });
  await h.loadPage();
  h.field("report-checkout", "address", "Partial departure");
  h.field("report-checkout", "km", "");
  h.field("report-checkout", "departedAt", "");
  await h.edit();
  const button = walkElements(h.render()).find(node => node.type === "button" &&
    node.props["aria-label"] === undefined && node.props.children === "保存草稿");
  button.props.onClick();
  await new Promise(done => setImmediate(done));
  assert.deepEqual(h.requests.map(request => request.url), ["/api/driver/report-vehicle-drafts"]);
  const body = JSON.parse(h.requests[0].options.body).draft;
  assert.equal(body.reportId, null);
  assert.equal(body.fields["report-checkout/address"], "Partial departure");
  assert.match(renderToStaticMarkup(h.render()), /草稿已保存，尚未提交/);
  h.field("report-checkout", "km", "100");
  h.field("report-checkout", "departedAt", "0900");
  await h.edit();
  assert.match(renderToStaticMarkup(h.render()), /草稿（尚未提交）/);
});

test("complete report submits the captured header and both locations atomically", async () => {
  const date = fixture.serviceDate;
  const createdReport = { ...fixture, serviceDate: date, version: 1,
    departureAddress: "車庫", departureKm: 100,
    header: { assignmentId: id, vehicleNumber: "Linked plate", driverName: "Linked driver", passengerCount: null } };
  const h = draftHarness({ saved: null, savedReports: [], createdReport, disableHeaderAfterDraft: true });
  await h.loadPage();
  h.states[10] = date;
  await h.loadDefaults();
  h.states[12] = id;
  for (const [form, name, value] of [
    ["report-header", "serviceDate", date], ["report-header", "vehicleId", id],
    ["report-header", "driverName", "Linked driver"], ["report-header", "passengerCount", ""],
    ["report-header", "assignmentId", id], ["report-checkout", "address", "車庫"],
    ["report-checkout", "km", "100"], ["report-checkout", "departedAt", "09:00"],
    ["report-edit-return", "address", "車庫"], ["report-edit-return", "km", "125"],
    ["report-edit-return", "returnedAt", "17:00"],
  ]) h.field(form, name, value);
  const button = walkElements(h.render()).find(node => node.type === "button" && node.props.children === "提交日报");
  button.props.onClick();
  await new Promise(done => setImmediate(done));
  assert.deepEqual(h.requests.map(request => request.url),
    ["/api/driver/report-vehicle-drafts", "/api/driver/report-vehicle-submit"]);
  const command = JSON.parse(h.requests[1].options.body);
  assert.equal(command.payload.header.vehicleNumber, "Linked plate");
  assert.equal(command.payload.header.driverName, "Linked driver");
  assert.equal(command.payload.departure.address, "車庫");
  assert.equal(command.payload.return.km, 125);
  const tree = h.render();
  assert.match(renderToStaticMarkup(tree), /日报已提交/);
  const submitButton = walkElements(tree).find(node => node.type === "button" && node.props.children === "提交日报");
  assert.equal(submitButton.props.disabled, true);
});

test("resetting a new report on the same day retains loaded defaults", async () => {
  const h = draftHarness({ saved: null });
  await h.loadPage();
  const today = h.states[10];
  h.states[11] = { ...defaultsFixture, serviceDate: today, orders: [defaultsFixture.orders[0]] };
  h.states[12] = id;
  const button = walkElements(h.render()).find(node => node.type === "button" && node.props.children === "＋ 新建日报");
  await button.props.onClick();
  assert.equal(h.states[11].serviceDate, today);
  assert.equal(h.states[12], "");
});

test("history link opens and saves a private draft beyond the recent list", async () => {
  const old = { ...fixture, id: id.replace(/1$/, "2"), departureAddress: "Older depot" };
  const h = draftHarness({ initialReportId: old.id, saved: old, savedReports: [fixture], details: [old] });
  let html = renderToStaticMarkup(await h.loadPage());
  assert.match(html, /value="Older depot"/);
  h.field("report-header", "vehicleNumber", "Updated plate");
  const tree = await h.edit();
  walkElements(tree).find(node => node.type === "button" && node.props.children === "保存草稿").props.onClick();
  await new Promise(done => setImmediate(done));
  html = renderToStaticMarkup(h.render());
  assert.match(html, /value="Older depot"/);
  assert.equal(h.states[0].reports.find(report => report.id === old.id).version, 1);
  assert.equal(JSON.parse(h.requests[0].options.body).draft.fields["report-header/vehicleNumber"], "Updated plate");
});

test("opening an explicit report does not override it with a local draft for another report", async () => {
  const target = { ...fixture, id: id.replace(/1$/, "2"), departureAddress: "Target depot" };
  const oldDraft = { ...fixture, id: id.replace(/1$/, "3"), departureAddress: "Draft report" };
  const storage = memoryStorage();
  storage.setItem(`driver-report-draft:${id}`, JSON.stringify({
    reportId: oldDraft.id, version: oldDraft.version, serviceDate: oldDraft.serviceDate, starting: false,
    assignment: "", fields: { "report-edit-departure/address": "Unsaved depot" },
  }));
  const h = draftHarness({ storage, initialReportId: target.id, savedReports: [fixture], details: [target, oldDraft] });
  const html = renderToStaticMarkup(await h.loadPage());
  assert.match(html, /value="Target depot"/);
  assert.match(html, /草稿 1 · 车辆待选择/);
  assert.equal(h.states[1], target.id);
  assert.notEqual(storage.length, 0);
});

test("missing history report shows an error rather than another report", async () => {
  const h = draftHarness({ initialReportId: id.replace(/1$/, "2") });
  const html = renderToStaticMarkup(await h.loadPage());
  assert.match(html, /日報不存在或无权查看/);
  assert.doesNotMatch(html, /value="Synthetic depot"/);
});

test("incomplete report fields survive app switches, navigation and reload without submitting", async () => {
  const h = draftHarness();
  await h.loadPage();
  await h.selectReport(id);
  h.field("report-header", "serviceDate", fixture.serviceDate);
  h.field("report-header", "driverName", "Draft driver");
  h.field("report-header", "passengerCount", "");
  h.field("report-header", "dutyStartTime", "2");
  h.field("report-header", "dutyEndTime", "0215");
  h.field("report-edit-departure", "address", "Unsaved depot");
  h.field("report-edit-departure", "km", "");
  h.field("report-edit-return", "address", "Unsaved return");
  const tree = await h.edit();
  assert.equal(walkElements(tree).find(node => node.type?.name === "DriverNavigation").props.canLeave(), true);
  h.visibility("hidden");
  assert.notEqual(h.states[0], null, "hiding must not destroy the live form");
  h.pageHide();
  h.visibility("visible");
  await h.loadPage();
  assert.equal(h.states[9], true);
  const restored = draftHarness({ storage: h.storage });
  const html = renderToStaticMarkup(await restored.loadPage());
  for (const value of ["Draft driver", "Unsaved depot", "Unsaved return", "0215"])
    assert.ok(html.includes(`value="${value}"`), value);
  assert.match(html, /name="dutyStartTime"[^>]*value="2"/);
  assert.match(html, /name="dutyEndTime"[^>]*value="0215"/);
  assert.doesNotMatch(html, /dutyStartDate|dutyEndDate|出勤点呼日期|退勤点呼日期/);
  assert.match(html, /name="passengerCount"[^>]*value=""/);
  assert.match(html, /aria-label="出库公里表"[^>]*value=""/);
  assert.match(html, /已恢复本机草稿/);
});

test("draft storage is account-isolated, rejects stale versions and is cleared on sign-out", async () => {
  const h = draftHarness();
  await h.loadPage();
  await h.selectReport(id);
  h.field("report-header", "vehicleNumber", "Private draft");
  await h.edit();
  const other = draftHarness({ storage: h.storage, user: id.replace(/1$/, "2") });
  assert.doesNotMatch(renderToStaticMarkup(await other.loadPage()), /Private draft/);
  const changed = draftHarness({ storage: h.storage, saved: { ...fixture, version: 2 } });
  const html = renderToStaticMarkup(await changed.loadPage());
  assert.match(html, /草稿对应的日报已变化/);
  assert.doesNotMatch(html, /value="Private draft"/);
  assert.equal(h.storage.length, 1, "conflicting draft is not silently discarded");
  h.signOut();
  assert.equal(h.storage.length, 0);
});

test("different legacy local and cloud drafts remain separate without overwriting", async () => {
  const storage = memoryStorage();
  storage.setItem(`driver-report-draft:${id}`, JSON.stringify({
    reportId: id, version: fixture.version, serviceDate: fixture.serviceDate, starting: false,
    assignment: "", fields: { "report-header/vehicleNumber": "Local edit" }, stopIds: [],
  }));
  const cloud = { reportId: id, version: fixture.version, serviceDate: fixture.serviceDate,
    assignment: "", fields: { "report-header/vehicleNumber": "Other device edit" }, stopIds: [] };
  const h = draftHarness({ storage, cloudDrafts: [cloud] });
  const html = renderToStaticMarkup(await h.loadPage());
  assert.match(html, /草稿 1/);
  assert.match(html, /草稿 2/);
  h.field("report-header", "vehicleNumber", "Local edit");
  const tree = h.render();
  walkElements(tree).find(node => node.type === "button" && node.props.children === "保存草稿").props.onClick();
  await new Promise(done => setImmediate(done));
  assert.equal(h.requests.length, 1);
  const saved = JSON.parse(h.requests[0].options.body);
  assert.equal(saved.expected, null);
  assert.notEqual(saved.draft.draftId, id.replace(/1$/, "2"));
  assert.equal(reportDrafts.readReportDrafts(storage, id)[0].draft.fields["report-header/vehicleNumber"], "Local edit");
});

test("new report draft restores its date, selected order and incomplete departure", async () => {
  const h = draftHarness({ saved: null });
  await h.loadPage();
  h.states[10] = fixture.serviceDate;
  h.states[12] = defaultsFixture.orders[1].assignmentId;
  h.field("report-header", "serviceDate", fixture.serviceDate);
  h.field("report-checkout", "address", "New draft depot");
  h.field("report-checkout", "departedAt", "09");
  await h.edit();
  const restored = draftHarness({ storage: h.storage, saved: null });
  const html = renderToStaticMarkup(await restored.loadPage());
  assert.equal(restored.states[10], fixture.serviceDate);
  assert.equal(restored.states[12], defaultsFixture.orders[1].assignmentId);
  assert.equal(restored.states[8], true);
  assert.match(html, /value="New draft depot"/);
  assert.match(html, /name="departedAt"[^>]*value="09"/);
  await restored.loadDefaults();
  assert.equal(restored.states[12], defaultsFixture.orders[1].assignmentId, "loading defaults must not reset the restored order");
});

for (const status of [200, 409])
test(`report submission ${status === 200 ? "clears" : "retains"} the local draft`, async () => {
  const h = draftHarness({ status });
  await h.loadPage();
  await h.selectReport(id);
  await h.loadDefaults();
  for (const [form, name, value] of [
    ["report-header", "serviceDate", fixture.serviceDate], ["report-header", "vehicleNumber", "Draft"],
    ["report-header", "driverName", ""], ["report-header", "passengerCount", ""],
    ["report-edit-departure", "address", "Synthetic depot"], ["report-edit-departure", "km", "100"],
    ["report-edit-departure", "departedAt", "23:00"],
    ["report-edit-return", "address", "Synthetic return"], ["report-edit-return", "km", "142.5"],
    ["report-edit-return", "returnedAt", "02:30"],
  ]) h.field(form, name, value);
  const tree = await h.edit();
  walkElements(tree).find(node => node.type === "button" && node.props.children === "提交日报").props.onClick();
  await new Promise(done => setImmediate(done));
  assert.equal(h.storage.length, status === 200 ? 0 : 1);
});

test("adding a stop remains a draft and preserves other unfinished fields", async () => {
  const h = draftHarness();
  await h.loadPage();
  await h.selectReport(id);
  h.field("report-header", "driverName", "Unfinished driver");
  const tree = await h.edit();
  const save = walkElements(tree).find(node => node.type?.name === "AddStopForm").props.save;
  await save("add_stop", {});
  const after = h.render();
  walkElements(after).find(node => node.type === "button" && node.props.children === "保存草稿").props.onClick();
  await new Promise(done => setImmediate(done));
  const stored = reportDrafts.readReportDrafts(h.storage, id)[0].draft;
  assert.equal(stored.version, 1);
  assert.equal(stored.fields["report-header/driverName"], "Unfinished driver");
  assert.equal(stored.stopIds.length, 1);
  assert.deepEqual(h.requests.map(request => request.url), ["/api/driver/report-vehicle-drafts"]);
});

test("incomplete stop prevents submission and preserves the online draft", async () => {
  const h = draftHarness({ saved: null, savedReports: [] });
  await h.loadPage();
  h.states[10] = fixture.serviceDate;
  await h.loadDefaults();
  h.states[12] = id;
  for (const [form, name, value] of [
    ["report-header", "serviceDate", fixture.serviceDate], ["report-header", "vehicleId", id],
    ["report-header", "driverName", ""], ["report-header", "passengerCount", ""],
    ["report-checkout", "address", "Hotel A"], ["report-checkout", "km", "100"],
    ["report-checkout", "departedAt", "09:00"], ["report-edit-return", "address", "Hotel B"],
    ["report-edit-return", "km", "150"], ["report-edit-return", "returnedAt", "18:00"],
  ]) h.field(form, name, value);
  const add = walkElements(h.render()).find(node => node.type?.name === "AddStopForm").props.save;
  await add("add_stop", {});
  h.field(`report-stop-${id}`, "address", "Unfinished stop");
  h.field(`report-stop-${id}`, "km", "");
  h.field(`report-stop-${id}`, "arrivedAt", "");
  h.field(`report-stop-${id}`, "departedAt", "");
  const tree = await h.edit();
  walkElements(tree).find(node => node.type === "button" && node.props.children === "提交日报").props.onClick();
  await new Promise(done => setImmediate(done));
  assert.deepEqual(h.requests.map(request => request.url), ["/api/driver/report-vehicle-drafts"]);
  assert.match(renderToStaticMarkup(h.render()), /補齐|补齐/);
  assert.equal(JSON.parse(h.requests[0].options.body).draft.fields[`report-stop-${id}/address`], "Unfinished stop");
});

test("removing a submitted stop remains private until resubmission", async () => {
  const stop = { id: id.replace(/1$/, "2"), address: "Old stop",
    arrivedAt: fixture.departedAt, arrivedKm: 100, departedAt: fixture.returnedAt, departedKm: 120 };
  const saved = { ...fixture, stops: [stop] };
  const h = draftHarness({ saved });
  await h.loadPage();
  const tree = h.render();
  await walkElements(tree).find(node => node.type?.name === "StopRow").props.removeStop(stop.id);
  const updated = h.render();
  assert.equal(h.states[0].reports[0].stops.length, 1);
  walkElements(updated).find(node => node.type === "button" && node.props.children === "保存草稿").props.onClick();
  await new Promise(done => setImmediate(done));
  const draft = JSON.parse(h.requests[0].options.body).draft;
  assert.equal(draft.fields[`report-deleted-stop/${stop.id}`], "1");
  assert.deepEqual(h.requests.map(request => request.url), ["/api/driver/report-vehicle-drafts"]);
});

test("storage errors are visible and prevent navigation from discarding edits", async () => {
  const storage = memoryStorage();
  storage.setItem = () => { throw new Error("Storage blocked"); };
  const h = draftHarness({ storage });
  await h.loadPage();
  await h.selectReport(id);
  h.field("report-header", "vehicleNumber", "Keep live");
  const tree = await h.edit();
  assert.equal(walkElements(tree).find(node => node.type?.name === "DriverNavigation").props.canLeave(), false);
  assert.match(renderToStaticMarkup(h.render()), /无法保留本机草稿/);
  assert.notEqual(h.states[0], null);
});

test("local report drafts on the same date remain independent and account scoped", () => {
  const storage = memoryStorage();
  const otherId = id.replace(/1$/, "2");
  const first = { reportId: null, version: 0, serviceDate: fixture.serviceDate,
    starting: true, assignment: "", fields: { "report-header/vehicleNumber": "A" }, stopIds: [] };
  const second = { ...first, fields: { "report-header/vehicleNumber": "B" } };
  reportDrafts.writeReportDraft(storage, id, first);
  reportDrafts.writeReportDraft(storage, id, first, id);
  reportDrafts.writeReportDraft(storage, id, second, otherId);
  reportDrafts.writeReportDraft(storage, otherId, second, id);
  const drafts = reportDrafts.readReportDrafts(storage, id);
  assert.equal(drafts.length, 3);
  assert.equal(drafts.find(item => item.id === null).draft.fields["report-header/vehicleNumber"], "A");
  assert.equal(drafts.find(item => item.id === otherId).draft.fields["report-header/vehicleNumber"], "B");
  reportDrafts.writeReportDraft(storage, id, null, id);
  assert.equal(reportDrafts.readReportDraft(storage, id, otherId).fields["report-header/vehicleNumber"], "B");
  assert.equal(reportDrafts.readReportDraft(storage, otherId, id).fields["report-header/vehicleNumber"], "B");
  assert.equal(reportDrafts.readReportDraft(storage, id).fields["report-header/vehicleNumber"], "A");
});

test("legacy local draft migration never overwrites an existing draft or loses data on storage failure", () => {
  const storage = memoryStorage();
  const old = { reportId: null, version: 0, serviceDate: fixture.serviceDate,
    starting: true, assignment: "", fields: { "report-checkout/km": "123" }, stopIds: [] };
  reportDrafts.writeReportDraft(storage, id, old);
  reportDrafts.writeReportDraft(storage, id, { ...old, fields: { "report-checkout/km": "456" } }, id);
  assert.throws(() => reportDrafts.migrateLegacyReportDraft(storage, id, id));
  assert.equal(reportDrafts.readReportDraft(storage, id).fields["report-checkout/km"], "123");
  assert.equal(reportDrafts.readReportDraft(storage, id, id).fields["report-checkout/km"], "456");
  const otherId = id.replace(/1$/, "2");
  const failing = { ...storage, setItem() { throw new Error("storage full"); } };
  assert.throws(() => reportDrafts.migrateLegacyReportDraft(failing, id, otherId), /storage full/);
  assert.equal(reportDrafts.readReportDraft(storage, id).fields["report-checkout/km"], "123");
  reportDrafts.migrateLegacyReportDraft(storage, id, otherId);
  assert.equal(reportDrafts.readReportDraft(storage, id), null);
  assert.equal(reportDrafts.readReportDraft(storage, id, otherId).fields["report-checkout/km"], "123");
});

test("legacy local drafts reconcile only with their exact migrated cloud base", () => {
  const storage = memoryStorage();
  const draftId = id.replace(/1$/, "2");
  const fallbackId = id.replace(/1$/, "3");
  const legacyBase = { reportId: id, version: 1, serviceDate: fixture.serviceDate,
    assignment: "", fields: { "report-edit-return/km": "100" }, stopIds: [] };
  const cloud = { ...legacyBase, version: 2, draftId, legacyBase };
  const local = { ...legacyBase, starting: false, fields: { "report-edit-return/km": "120" }, cloudBase: legacyBase };
  reportDrafts.writeReportDraft(storage, id, local);
  const migrated = reportDrafts.migrateLegacyReportDraftForVehicles(storage, id, [cloud], () => fallbackId);
  assert.equal(migrated.draftId, draftId);
  assert.equal(migrated.version, 2);
  assert.equal(migrated.fields["report-edit-return/km"], "120");
  assert.equal(migrated.cloudBase.draftId, draftId);
  reportDrafts.writeReportDraft(storage, id, local);
  const separate = reportDrafts.migrateLegacyReportDraftForVehicles(storage, id, [cloud], () => fallbackId);
  assert.equal(separate.draftId, fallbackId);
  assert.equal(separate.version, 1);
  assert.equal(separate.cloudBase, null);
  assert.equal(reportDrafts.readReportDraft(storage, id, draftId).fields["report-edit-return/km"], "120");
});

test("signing out from other driver sections clears only report draft keys", () => {
  const { clearReportDrafts } = load("lib/driver/report-draft.ts");
  const storage = memoryStorage();
  storage.setItem(`driver-report-draft:${id}`, "{}");
  storage.setItem("unrelated", "retain");
  clearReportDrafts(storage);
  assert.equal(storage.length, 1);
  assert.equal(storage.getItem("unrelated"), "retain");
  assert.match(readFileSync(new URL("../app/driver/driver-brand.tsx", import.meta.url), "utf8"),
    /signOutError\) throw signOutError;[\s\S]*clearReportDrafts\(sessionStorage\)/);
});

test("saved reports poll latest plates but never overwrite dirty or saving forms, including late responses", async () => {
  for (const mode of ["clean", "dirty", "saving", "late-dirty"]) {
    const data = { vehicleLinking: true, reports: [{ ...fixture,
      header: { vehicleNumber: "BASE", assignmentId: id, driverName: "Driver", passengerCount: 1 },
      orderOptions: [{ assignmentId: id, label: "Synthetic order", vehicleNumber: "BASE" }],
    }], depot: null };
    const states = [data, id, "", "", false, mode === "saving", 0, Date.now(),
      false, mode === "dirty", fixture.serviceDate, null, "", "", null, [], [], false];
    let cursor = 0; const effects = []; let tick; let resolve; let signal; let cleared = false; let historyRequests = 0;
    const Component = load("app/driver/report/report.tsx", {
      react: { ...React, useEffect: effect => effects.push(effect), useRef: value => ({ current: value }),
        useState: initial => { const index = cursor++; if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
          return [states[index], value => { states[index] = typeof value === "function" ? value(states[index]) : value; }]; } },
      "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
      "@/lib/supabase/browser": {}, "@/lib/driver/orders": {}, "@/lib/driver/reports": reports,
    }, { document: { visibilityState: "visible" }, AbortController,
      setInterval: (callback, delay) => { assert.equal(delay, 10000); tick = callback; return 1; },
      clearInterval: timer => { assert.equal(timer, 1); cleared = true; },
      fetch: async (url, options) => {
        if (url.startsWith("/api/driver/report-history?month=")) {
          historyRequests++;
          return Response.json({ reports: [{ id, serviceDate: fixture.serviceDate, returnedAt: fixture.returnedAt }] });
        }
        assert.equal(url, "/api/driver/reports"); signal = options.signal;
        return new Promise(done => { resolve = done; });
      } }).default;
    const tree = Component();
    const cleanup = effects[1]();
    if (mode === "dirty" || mode === "saving") { assert.equal(tick, undefined); continue; }
    tick();
    if (mode === "late-dirty") {
      const walk = node => !React.isValidElement(node) ? [] :
        [node, ...React.Children.toArray(node.props.children).flatMap(walk)];
      walk(tree).find(node => node.props["aria-label"] === "日報基本信息").props.onInput();
    }
    resolve(Response.json({ ...data, reports: [{ ...data.reports[0],
      header: { ...data.reports[0].header, vehicleNumber: "NEW" } }] }));
    await new Promise(done => setImmediate(done));
    assert.equal(states[0].reports[0].header.vehicleNumber, mode === "clean" ? "NEW" : "BASE");
    assert.equal(historyRequests, 0);
    cleanup(); assert.equal(signal.aborted, true); assert.equal(cleared, true);
    const html = renderToStaticMarkup(tree);
    assert.doesNotMatch(html, /日報关联訂単|name="assignmentId"/);
    assert.doesNotMatch(html, /修改并保存也会更新訂単/);
  }
});

test("polling keeps the selected historical report outside the recent list", async () => {
  const old = { ...fixture, id: id.replace(/1$/, "2"), departureAddress: "Old depot" };
  const recent = [fixture, ...Array.from({ length: 30 }, (_, index) => ({
    ...fixture, id: `${id.slice(0, -12)}${String(index + 100).padStart(12, "0")}`,
  }))];
  const states = [{ reports: [fixture, old], depot: null }, old.id, "", "", false, false, 0, Date.now(),
    false, false, fixture.serviceDate, null, "", "", null, [], [], false];
  const effects = [];
  let cursor = 0, tick, historyRequests = 0, detailRequests = 0;
  const Component = load("app/driver/report/report.tsx", {
    react: { ...React, useEffect: effect => effects.push(effect), useRef: value => ({ current: value }),
      useState: initial => { const index = cursor++; if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
        return [states[index], value => { states[index] = typeof value === "function" ? value(states[index]) : value; }]; } },
    "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/supabase/browser": {}, "@/lib/driver/orders": {}, "@/lib/driver/reports": reports,
  }, { document: { visibilityState: "visible" }, AbortController,
    setInterval: callback => { tick = callback; return 1; }, clearInterval() {},
    fetch: async url => {
      if (url.startsWith("/api/driver/report-history?month=")) {
        historyRequests++;
        return Response.json({ reports: [fixture, old].map(({ id: reportId, serviceDate, returnedAt }) =>
          ({ id: reportId, serviceDate, returnedAt })) });
      }
      if (url.startsWith("/api/driver/report-history?reportId=")) {
        detailRequests++;
        return Response.json({ report: { ...old, version: 2 } });
      }
      return Response.json({ reports: recent, depot: null });
    },
  }).default;
  Component();
  const cleanup = effects[1]();
  tick();
  await new Promise(done => setImmediate(done));
  assert.equal(states[0].reports.find(item => item.id === old.id).version, 2);
  assert.equal(historyRequests, 1);
  assert.equal(detailRequests, 1);
  cleanup();
});

test("report action buttons remain fixed above the viewport", () => {
  const css = readFileSync(new URL("../app/driver/report/report.module.css", import.meta.url), "utf8");
  assert.match(css, /\.floatingActions\{[^}]*position:fixed/);
  assert.match(css, /@media\(max-width:639px\)\{[\s\S]*?\.floatingActions\{[^}]*left:0/);
});

test("new report shortcut stays visible while report data is loading", () => {
  const states = [null, null, "", "", true, false, 0, Date.now(), false, false,
    fixture.serviceDate, null, "", "", null, [], [], false];
  let cursor = 0;
  const Component = load("app/driver/report/report.tsx", {
    react: { ...React, useEffect() {}, useRef: value => ({ current: value }),
      useState: initial => { const index = cursor++; return [index in states ? states[index] :
        typeof initial === "function" ? initial() : initial, () => {}]; } },
    "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/supabase/browser": {}, "@/lib/driver/orders": {}, "@/lib/driver/reports": reports,
  }).default;
  const html = renderToStaticMarkup(React.createElement(Component));
  assert.match(html, /刷新日報<\/button><button class="driver-link" disabled="" title="日报加载完成后可新建" aria-label="新建日报（日报加载完成后可新建）">＋ 新建日报<\/button>/);
});

for (const { first, differentDate } of [
  { first: "defaults", differentDate: false },
  { first: "reports", differentDate: false },
  { first: "reports", differentDate: true },
])
test(`parallel report loading preserves drafts when ${first} finishes first${differentDate ? " on a different date" : ""}`, async () => {
  const states = [], refs = [], effects = [], requests = new Map();
  const storage = memoryStorage();
  const draftDate = differentDate ? "2026-10-28" : fixture.serviceDate;
  storage.setItem(`driver-report-draft:${id}`, JSON.stringify({
    reportId: null, version: 0, serviceDate: draftDate, starting: true,
    assignment: defaultsFixture.orders[1].assignmentId, fields: { "report-checkout/address": "Draft depot" },
  }));
  let stateCursor = 0, refCursor = 0;
  const Component = load("app/driver/report/report.tsx", {
    react: { ...React,
      useState: initial => {
        const index = stateCursor++;
        if (!(index in states)) states[index] = index === 10 ? fixture.serviceDate : typeof initial === "function" ? initial() : initial;
        return [states[index], value => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
      },
      useRef: initial => refs[refCursor++] ??= { current: initial },
      useEffect: effect => effects.push(effect),
    },
    "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/driver/orders": { createDriverRequestId: () => id }, "@/lib/driver/reports": reports,
    "@/lib/supabase/browser": { createClient: () => ({ auth: {
      getUser: async () => ({ data: { user: { id } }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    } }) },
  }, {
    document: { visibilityState: "visible", addEventListener() {}, removeEventListener() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    sessionStorage: storage, AbortController, setInterval: () => 1, clearInterval() {},
    fetch: (url, options) => url === "/api/driver/report-vehicle-drafts"
      ? Promise.resolve(Response.json({ drafts: [] }))
      : url.includes("report-history") ? Promise.resolve(Response.json({ reports: [] }))
      : new Promise(resolve => requests.set(url.includes("report-defaults") ? "defaults" : "reports",
        { resolve, signal: options.signal })),
  }).default;
  function render() { stateCursor = 0; refCursor = 0; effects.length = 0; return Component(); }
  render();
  const stopReports = effects[0]();
  const stopDefaults = effects[2]();
  assert.deepEqual([...requests.keys()].sort(), ["defaults", "reports"]);
  const results = { defaults: defaultsFixture, reports: { reports: [], depot: null } };
  requests.get(first).resolve(Response.json(results[first]));
  await new Promise(done => setImmediate(done));
  render();
  const second = first === "defaults" ? "reports" : "defaults";
  let stopNewDefaults;
  if (differentDate) {
    const oldRequest = requests.get("defaults");
    stopDefaults();
    assert.equal(oldRequest.signal.aborted, true);
    stopNewDefaults = effects[2]();
    oldRequest.resolve(Response.json(defaultsFixture));
    await new Promise(done => setImmediate(done));
    assert.equal(states[11], null);
    results.defaults = { ...defaultsFixture, serviceDate: draftDate };
    assert.equal(requests.get("defaults").signal.aborted, false);
  }
  requests.get(second).resolve(Response.json(results[second]));
  await new Promise(done => setImmediate(done));
  const html = renderToStaticMarkup(render());
  assert.match(html, /value="Draft depot"/);
  assert.match(html, /已恢复本机草稿/);
  assert.equal(states[12], defaultsFixture.orders[1].assignmentId);
  assert.equal(states[11].serviceDate, draftDate);
  stopNewDefaults?.(); stopDefaults(); stopReports();
});

test("cancelled report loading does not restore a draft after history lookup finishes", async () => {
  const states = [], effects = [];
  const storage = memoryStorage();
  storage.setItem(`driver-report-draft:${id}`, JSON.stringify({
    reportId: null, version: 0, serviceDate: fixture.serviceDate, starting: true,
    assignment: "", fields: { "report-checkout/address": "Draft depot" },
  }));
  let cursor = 0, resolveHistory;
  const Component = load("app/driver/report/report.tsx", {
    react: { ...React, useEffect: effect => effects.push(effect), useRef: value => ({ current: value }),
      useState: initial => {
        const index = cursor++;
        states[index] = typeof initial === "function" ? initial() : initial;
        return [states[index], value => { states[index] = value; }];
      } },
    "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/driver/orders": { createDriverRequestId: () => id }, "@/lib/driver/reports": reports,
    "@/lib/supabase/browser": { createClient: () => ({ auth: {
      getUser: async () => ({ data: { user: { id } }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    } }) },
  }, {
    document: { visibilityState: "visible", addEventListener() {}, removeEventListener() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    sessionStorage: storage, AbortController, setInterval: () => 1, clearInterval() {},
    fetch: url => url.includes("report-history")
      ? new Promise(resolve => { resolveHistory = resolve; })
      : Promise.resolve(Response.json(url === "/api/driver/report-vehicle-drafts"
        ? { drafts: [] } : { reports: [], depot: null })),
  }).default;
  Component();
  const stop = effects[0]();
  await new Promise(done => setImmediate(done));
  assert.equal(typeof resolveHistory, "function");
  stop();
  resolveHistory(Response.json({ reports: [] }));
  await new Promise(done => setImmediate(done));
  assert.equal(states[0], null);
  assert.equal(states[14], null);
});

test("report defaults API validates date and identity and exposes only minimal no-store defaults", async () => {
  function defaultsHandler({ deny, result = defaultsFixture, error = null } = {}) {
    const calls = [];
    const api = load("app/api/driver/report-defaults/route.ts", {
      "@/lib/api-response": { jsonResponse }, "@/lib/driver/reports": reports,
      "@/lib/driver/authorization": { requireDriver: async () => deny ? { response: jsonResponse({}, { status: deny }) } :
        { supabase: { rpc: async (name, args) => { calls.push({ name, args }); return { data: result, error }; } } } },
    });
    return { ...api, calls };
  }
  for (const deny of [401, 403, 404, 503]) {
    const h = defaultsHandler({ deny });
    assert.equal((await h.GET(new Request("https://driver.example/api/driver/report-defaults?date=2026-10-27"))).status, deny);
    assert.equal(h.calls.length, 0);
  }
  for (const query of ["", "?date=2026-02-30", "?date=2026-10-27&driverId=x", "?date=2026-10-27&date=2026-10-28"]) {
    const h = defaultsHandler();
    assert.equal((await h.GET(new Request(`https://driver.example/api/driver/report-defaults${query}`))).status, 400);
    assert.equal(h.calls.length, 0);
  }
  const h = defaultsHandler();
  const response = await h.GET(new Request("https://driver.example/api/driver/report-defaults?date=2026-10-27"));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert.deepEqual(await response.json(), defaultsFixture);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls)), [{ name: "driver_report_defaults_v2", args: { target_date: fixture.serviceDate } }]);
  for (const options of [{ result: null }, { result: { ...defaultsFixture, password: "no" } },
    { result: { ...defaultsFixture, orders: [{ ...defaultsFixture.orders[0], price: 999 }] } }])
    assert.equal((await defaultsHandler(options).GET(new Request("https://driver.example?date=2026-10-27"))).status, 500);
  assert.equal((await defaultsHandler({ error: { code: "XX000" } }).GET(new Request("https://driver.example?date=2026-10-27"))).status, 503);
});

test("incomplete new report stays editable before vehicle selection and uses garage labels", () => {
  const states = [{ reports: [], depot: { name: "Wrong depot", address: "Wrong address" } },
    null, "", "", false, false, 0, Date.now(), false, false, fixture.serviceDate, defaultsFixture, "", "", null, [], [], false,
    [], [], "", { serviceDate: fixture.serviceDate, vehicles: [{ id, name: "Test", plate: "Linked plate" }], hasOrders: true }, "", ""];
  const runtime = require("react/jsx-runtime");
  let cursor; let refCursor; let select; let checkoutProps; let vehicleOption;
  const header = { reportValidity: () => true, fields: { serviceDate: fixture.serviceDate,
    vehicleNumber: "Manual plate", driverName: "Manual name", passengerCount: "" } };
  function capture(create) {
    return (type, props, ...rest) => {
      if (props?.["aria-label"] === "車両番号") select = props;
      if (props?.role === "option" && props["aria-selected"] === false) vehicleOption = props;
      if (typeof type === "function" && type.name === "LocationRows") checkoutProps = props;
      return create(type, props, ...rest);
    };
  }
  const Component = load("app/driver/report/report.tsx", {
    react: { ...React, useEffect() {}, useRef: v => ({ current: refCursor++ === 1 ? header : v }),
      useState: initial => { const i = cursor++; if (i >= states.length) states[i] = initial;
        return [states[i], v => { states[i] = typeof v === "function" ? v(states[i]) : v; }]; } },
    "react/jsx-runtime": { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) },
    "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/supabase/browser": {}, "@/lib/driver/orders": { createDriverRequestId: () => id }, "@/lib/driver/reports": reports,
  }, {
    window: { confirm: () => true },
    fetch: async () => Response.json({ reports: [] }),
    FormData: class { constructor(form) { this.get = name => form.fields[name] ?? ""; } },
  }).default;
  function render() { cursor = 0; refCursor = 0; return renderToStaticMarkup(React.createElement(Component)); }
  let html = render();
  assert.equal(checkoutProps.disabled, false);
  assert.match(html, /请选择车辆/);
  const headerMarkup = html.match(/<form[^>]*aria-label="日報基本信息"[^>]*>([\s\S]*?)<\/form>/)[1];
  assert.deepEqual([...headerMarkup.matchAll(/aria-label="([^"]+)"/g)].map(match => match[1]),
    ["日期", "客数", "車両番号", "運転手", "出勤点呼時間", "退勤点呼時間"]);
  assert.doesNotMatch(headerMarkup, /driver-card/);
  select.onClick();
  render();
  vehicleOption.onClick();
  html = render();
  assert.equal(checkoutProps.disabled, false);
  assert.doesNotMatch(html, /关联当天訂単|Linked order name/);
  assert.match(html, /Linked plate/);
  assert.match(html, /value="Linked driver"/);
  assert.match(html, /aria-label="開始地点地址"[^>]*value="車庫"/);
  assert.doesNotMatch(html, /Wrong address|Wrong depot/);
  assert.doesNotMatch(html, /value="Owner garage"/);
  states[0] = { reports: [{ ...fixture, header: { vehicleNumber: "Saved plate", driverName: "Saved name", passengerCount: null } }], depot: null };
  states[1] = fixture.id;
  states[23] = "";
  html = render();
  assert.match(html, /保留历史车牌：Saved plate/);
  assert.match(html, /value="Saved name"/);
  assert.doesNotMatch(html, /aria-label="关联当天訂単"/);
});

test("report order selectors display only names after database projections are migrated", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create type public.driver_daily_reports as (driver_id uuid, region_id uuid, service_date date, header jsonb);
    create function public.driver_report_defaults(target_date date) returns jsonb language sql as $$
      with o as (select 'Order Name'::text as customer),
      a as (select '${id}'::uuid as assignment_id, '09:00'::text as departure_time,
        'Airport'::text as pickup, 'Hotel'::text as destination)
      select jsonb_build_object('orders',jsonb_build_array(jsonb_build_object(
        'assignmentId',a.assignment_id,'time',a.departure_time,'pickup',a.pickup,'destination',a.destination)))
      from a cross join o
    $$;
    create function public.report_order_options(r public.driver_daily_reports) returns jsonb language sql as $$
      select coalesce(jsonb_agg(jsonb_build_object('assignmentId',x.id,
        'label',concat_ws(' · ',x.time,x.customer,x.pickup||' → '||x.destination),
        'vehicleNumber',x.plate)),'[]'::jsonb)
      from (select '${id}'::uuid as id,'09:00'::text as time,'Order Name'::text as customer,
        'Airport'::text as pickup,'Hotel'::text as destination,'Plate'::text as plate) x
    $$;
  `);
  await db.exec(readFileSync(new URL("../supabase/migrations/20261213000000_driver_report_order_names_only.sql", import.meta.url), "utf8"));
  const defaults = (await db.query("select public.driver_report_defaults_v2('2026-10-27') as value")).rows[0].value;
  const options = (await db.query("select public.report_order_options(null::public.driver_daily_reports) as value")).rows[0].value;
  assert.equal(defaults.orders[0].orderName, "Order Name");
  assert.deepEqual(options, [{ assignmentId: id, label: "Order Name", vehicleNumber: "Plate" }]);
});

test("defaults loader ignores late dates, does not select an order and surfaces failures", async () => {
  for (const mode of ["cancelled", "single", "wrong-date", "failed"]) {
    const states = [{ reports: [], depot: null }, null, "", "", false, false, 0, Date.now(),
      false, false, fixture.serviceDate, null, "", "", null, [], [], false];
    let cursor = 0; const effects = []; let resolve; let signal;
    const Component = load("app/driver/report/report.tsx", {
      react: { ...React, useEffect: effect => effects.push(effect), useRef: v => ({ current: v }),
        useState: initial => { const i = cursor++; if (!(i in states)) states[i] = typeof initial === "function" ? initial() : initial;
          return [states[i], v => { states[i] = typeof v === "function" ? v(states[i]) : v; }]; } },
      "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
      "@/lib/supabase/browser": {}, "@/lib/driver/orders": {}, "@/lib/driver/reports": reports,
    }, {
      AbortController, document: { visibilityState: "visible" },
      fetch: async (url, options) => {
        assert.equal(url, `/api/driver/report-defaults?date=${fixture.serviceDate}`);
        signal = options.signal;
        return new Promise(done => { resolve = done; });
      },
    }).default;
    renderToStaticMarkup(React.createElement(Component));
    const cleanup = effects[2]();
    if (mode === "cancelled") { cleanup(); assert.equal(signal.aborted, true); }
    resolve(Response.json({ ...defaultsFixture, serviceDate: mode === "wrong-date" ? "2026-10-28" : fixture.serviceDate,
      orders: [defaultsFixture.orders[0]] }, { status: mode === "failed" ? 503 : 200 }));
    await new Promise(done => setImmediate(done));
    if (mode === "single") {
      assert.equal(states[11].driverName, "Linked driver");
      assert.equal(states[12], "");
    } else {
      assert.equal(states[11], null);
      assert.equal(states[12], "");
      assert.equal(Boolean(states[13]), mode !== "cancelled");
    }
    cleanup();
  }
});
test("manual report header validates strict fields and shifts all dates preserving midnight and microseconds", () => {
  const header = { serviceDate: "2026-10-25", vehicleNumber: "TEST", driverName: "Manual", passengerCount: null };
  assert.equal(reports.reportHeaderSchema.safeParse(header).success, true);
  for (const change of [{ serviceDate: "2026-02-30" }, { passengerCount: -1 }, { passengerCount: 1.5 },
    { passengerCount: 1000 }, { driverName: "x".repeat(101) }, { driverId: id }])
    assert.equal(reports.reportHeaderSchema.safeParse({ ...header, ...change }).success, false);
  const original = { ...fixture, stops: [{ id, address: "Night stop",
    arrivedAt: "2026-10-28T00:10:32.123456+09:00", departedAt: "2026-10-28T00:30:45.654321+09:00",
    arrivedKm: 110, departedKm: 110 }] };
  const shifted = reports.reportOnDate(original, header.serviceDate);
  assert.equal(reports.toJapanInput(shifted.departedAt).slice(0, 16), "2026-10-25T23:00");
  assert.equal(shifted.stops[0].arrivedAt, "2026-10-25T15:10:32.123456Z");
  assert.equal(shifted.stops[0].departedAt, "2026-10-25T15:30:45.654321Z");
  assert.equal(reports.toJapanInput(shifted.returnedAt).slice(0, 16), "2026-10-26T02:30");
  assert.equal(reports.reportTotals(shifted).restMs, reports.reportTotals(original).restMs);
  assert.equal(reports.reportTotals(shifted).elapsedMs, reports.reportTotals(original).elapsedMs);
  assert.equal(reports.toJapanInput(shifted.rests[0].startedAt).slice(0, 10), "2026-10-25");
  assert.equal(original.serviceDate, fixture.serviceDate);
  assert.equal(reports.reportOnDate(original, original.serviceDate), original);
  const yearEnd = reports.reportOnDate(original, "2026-12-31");
  assert.equal(reports.toJapanInput(yearEnd.stops[0].arrivedAt).slice(0, 16), "2027-01-01T00:10");
  assert.equal(reports.reportTotals(yearEnd).restMs, reports.reportTotals(original).restMs);
  assert.equal(reports.reportCommandSchema.safeParse({ ...checkout, payload: { ...checkout.payload, header } }).success, true);
});
test("duty roll-call times are optional independent minute clocks and survive report date changes", () => {
  const header = { serviceDate: fixture.serviceDate, vehicleNumber: "", driverName: "", passengerCount: null,
    dutyStartTime: "23:30", dutyEndTime: "02:15" };
  assert.equal(reports.reportHeaderSchema.safeParse(header).success, true);
  assert.equal(reports.reportCommandSchema.safeParse({ ...checkout,
    payload: { ...checkout.payload, header } }).success, true);
  for (const field of ["dutyStartTime", "dutyEndTime"]) {
    for (const value of ["24:00", "12:60", "9:00", "", "12:00:00", 123, false])
      assert.equal(reports.reportHeaderSchema.safeParse({ ...header, [field]: value }).success, false);
    assert.equal(reports.reportHeaderSchema.safeParse({ ...header, [field]: null }).success, true);
  }
  const shifted = reports.reportOnDate({ ...fixture, header: {
    vehicleNumber: "", driverName: "", passengerCount: null, dutyStartTime: "23:30", dutyEndTime: "02:15",
  } }, "2026-10-25");
  assert.equal(shifted.header.dutyStartTime, "23:30");
  assert.equal(shifted.header.dutyEndTime, "02:15");
});
test("manual return is optional until filled, rolls past midnight and remains editable", () => {
  const form = fields => ({ get: name => fields[name] ?? "" });
  const open = { ...fixture, returnedAt: null, returnAddress: null, returnKm: null };
  assert.equal(reports.returnFromForm(open, form({}), fixture.departedAt), undefined);
  for (const fields of [{ address: "Depot" }, { km: "120" }, { returnedAt: "00:20" }])
    assert.throws(() => reports.returnFromForm(open, form(fields), fixture.departedAt), /同時填写/);
  const returned = reports.returnFromForm(open, form({ address: "Depot", km: "120", returnedAt: "00:20" }), fixture.departedAt);
  assert.equal(returned.returnedAt, "2026-10-27T15:20:00.000Z");
  assert.equal(reports.returnFromForm(fixture, form({ address: "Edited", km: "150", returnedAt: "02:30" }), fixture.departedAt).returnedAt, fixture.returnedAt);
  assert.throws(() => reports.returnFromForm(fixture, form({}), fixture.departedAt), /不能清空/);
  const command = { reportId: id, expectedVersion: 1, requestId: id, action: "edit_stops", payload: { stops: [], return: returned } };
  assert.equal(reports.reportCommandSchema.safeParse(command).success, true);
  assert.equal(reports.reportCommandSchema.safeParse({ ...command, payload: { stops: [], return: { ...returned, km: -1 } } }).success, false);
  assert.equal(reports.reportCommandSchema.safeParse({ ...command, payload: { stops: [], return: returned, force: true } }).success, true);
});
test("departure editing keeps its original Japan date, preserves seconds and validates input", () => {
  const form = fields => ({ get: name => fields[name] ?? "" });
  const fields = { address: "Edited depot", km: "99.5", departedAt: "00:15" };
  const value = reports.departureFromForm(fixture, form(fields));
  assert.equal(value.departedAt, "2026-10-26T15:15:00.000Z");
  assert.equal(value.address, "Edited depot");
  assert.equal(value.km, 99.5);
  const original = { ...fixture, departedAt: "2026-10-27T23:00:12.123456+09:00" };
  assert.equal(reports.departureFromForm(original, form({ ...fields, departedAt: "23:00" })).departedAt, original.departedAt);
  for (const departedAt of ["", "24:00", "bad"])
    assert.throws(() => reports.departureFromForm(fixture, form({ ...fields, departedAt })), /有效出库時間/);
  const command = { reportId: id, expectedVersion: 1, requestId: id, action: "edit_stops", payload: { stops: [], departure: value } };
  assert.equal(reports.reportCommandSchema.safeParse(command).success, true);
  for (const departure of [{ ...value, km: -1 }, { ...value, driverId: id },
    { ...value, departedAt: "2026-10-27T12:00" }, { ...value, address: "" }])
    assert.equal(reports.reportCommandSchema.safeParse({ ...command, payload: { stops: [], departure } }).success, false);
});
test("time-only stops roll forward in Japan across midnight, month and year boundaries", () => {
  for (const [previous, input, expected] of [
    ["2026-10-27T23:50:00+09:00", "00:10", "2026-10-27T15:10:00.000Z"],
    ["2026-10-31T23:50:00+09:00", "00:10", "2026-10-31T15:10:00.000Z"],
    ["2026-12-31T23:50:00+09:00", "00:10", "2026-12-31T15:10:00.000Z"],
    ["2026-10-27T09:00:00+09:00", "10:00", "2026-10-27T01:00:00.000Z"],
    ["2026-10-27T09:00:45+09:00", "09:00", "2026-10-27T00:00:45.000Z"],
  ]) assert.equal(reports.stopTime(input, previous), expected);
  assert.equal(reports.stopTime("", fixture.departedAt), null);
  for (const input of ["24:00", "1:30", "12:60", "12:30:01", "2026-10-27T12:30", "bad"])
    assert.throws(() => reports.stopTime(input, fixture.departedAt), /HH:mm/);
  const original = "2026-10-28T00:10:32.123456+09:00";
  assert.equal(reports.stopTime("00:10", fixture.departedAt, original), original);
  assert.equal(reports.stopTime("00:10", "2026-10-29T23:00:00+09:00", original), "2026-10-29T15:10:00.000Z");
  const first = reports.stopFromForm({ id, address: "a", arrivedAt: null, arrivedKm: null, departedAt: null, departedKm: null },
    { get: key => ({ address: "a", km: "110", arrivedAt: "23:55", departedAt: "00:10" })[key] }, fixture.departedAt);
  const second = reports.stopFromForm({ ...first, id: id.replace(/1$/, "2"), arrivedAt: null, departedAt: null },
    { get: key => ({ address: "b", km: "120", arrivedAt: "00:20", departedAt: "00:40" })[key] }, first.departedAt);
  assert.equal(first.departedAt, "2026-10-27T15:10:00.000Z");
  assert.equal(second.arrivedAt, "2026-10-27T15:20:00.000Z");
  assert.equal(second.departedAt, "2026-10-27T15:40:00.000Z");
  assert.equal(reports.reportTotals({ ...fixture, stops: [first, second] }).restMs, 35 * 60000);
});
test("force save preserves invalid fields and out-of-order times without changing saved values", () => {
  const previous = "2026-10-27T23:00:00+09:00";
  assert.equal(reports.stopTime("09:00", previous), "2026-10-28T00:00:00.000Z");
  assert.equal(reports.stopTime("09:00", previous, null, true), "2026-10-27T00:00:00.000Z");
  assert.equal(reports.stopTime("bad", previous, previous, true), previous);
  assert.equal(reports.stopTime("", previous, previous, true), previous);
  const form = fields => ({ get: name => fields[name] ?? "" });
  const departure = reports.departureFromForm(fixture, form({ address: "", km: "-1", departedAt: "25:61" }), true);
  assert.deepEqual(JSON.parse(JSON.stringify(departure)),
    { address: fixture.departureAddress, km: fixture.departureKm, departedAt: fixture.departedAt });
  const open = { ...fixture, returnedAt: null, returnAddress: null, returnKm: null };
  assert.equal(reports.returnFromForm(open, form({ address: "Return", km: "-1", returnedAt: "bad" }),
    fixture.departedAt, true), undefined);
  const keptReturn = reports.returnFromForm(fixture, form({ address: "", km: "99999999", returnedAt: "bad" }),
    fixture.departedAt, true);
  assert.deepEqual(JSON.parse(JSON.stringify(keptReturn)),
    { address: fixture.returnAddress, km: fixture.returnKm, returnedAt: fixture.returnedAt });
  const stop = { id, address: "Saved stop", arrivedAt: fixture.departedAt, arrivedKm: 100,
    departedAt: fixture.returnedAt, departedKm: 110 };
  const keptStop = reports.stopFromForm(stop, form({ address: "", km: "-1", arrivedAt: "bad", departedAt: "" }),
    fixture.departedAt, true);
  assert.deepEqual(JSON.parse(JSON.stringify(keptStop)), stop);
  const outOfOrderStop = reports.stopFromForm(stop, form({ address: "Saved stop", km: "110",
    arrivedAt: "08:00", departedAt: "07:00" }), fixture.departedAt, true);
  assert.ok(Date.parse(outOfOrderStop.departedAt) < Date.parse(outOfOrderStop.arrivedAt));
});
function handler({ deny, data = { reports: [], depot: null }, error = null } = {}) {
  const calls = [];
  const route = load("app/api/driver/reports/route.ts", {
    "@/lib/api-response": { jsonResponse },
    "@/lib/driver/reports": reports,
    "@/lib/driver/assignment-action": { isDriverActionOrigin: r => r.headers.get("origin") === "https://driver.example" },
    "@/lib/driver/test-runtime": { isDriverPwaEnabled: () => true },
    "@/lib/driver/authorization": { requireDriver: async () => deny ?
      { response: jsonResponse({ error: "Denied" }, { status: deny }) } :
      { response: null, supabase: { rpc: async (name, args) => {
        calls.push({ name, args });
        return { data: name === "driver_reports" ? data :
          name === "driver_report_drafts" ? data.drafts ?? [] : data, error };
      } } } },
  });
  return { ...route, calls };
}
function reportDraftHandler({ deny, data, error = null } = {}) {
  const calls = [];
  const route = load("app/api/driver/report-drafts/route.ts", {
    "@/lib/api-response": { jsonResponse },
    "@/lib/driver/report-draft": reportDrafts,
    "@/lib/driver/assignment-action": { isDriverActionOrigin: r => r.headers.get("origin") === "https://driver.example" },
    "@/lib/driver/test-runtime": { isDriverPwaTestMode: () => false },
    "@/lib/driver/authorization": { requireDriver: async () => deny ?
      { response: jsonResponse({ error: "Denied" }, { status: deny }) } :
      { response: null, supabase: { rpc: async (name, args) => {
        calls.push({ name, args });
        return { data: data ?? args, error };
      } } } },
  });
  return { ...route, calls };
}
test("cloud draft API validates ownership, origin, shape and explicit RPC outcomes", async () => {
  const draft = { reportId: null, version: 0, serviceDate: fixture.serviceDate, assignment: "",
    fields: { "report-checkout/address": "Partial" }, stopIds: [] };
  const request = (method, url, body) => new Request(url, { method,
    headers: { Origin: "https://driver.example", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  assert.equal((await reportDraftHandler({ deny: 401 }).POST(request("POST", "https://driver.example/api/driver/report-drafts", draft))).status, 401);
  const invalid = reportDraftHandler();
  assert.equal((await invalid.POST(request("POST", "https://driver.example/api/driver/report-drafts", { ...draft, starting: true }))).status, 400);
  assert.equal(invalid.calls.length, 0);
  assert.equal((await reportDraftHandler().DELETE(request("DELETE", "https://driver.example/api/driver/report-drafts?date=2026-02-30"))).status, 400);
  assert.equal((await reportDraftHandler().DELETE(request("DELETE", "https://driver.example/api/driver/report-drafts?date=2026-10-27", undefined))).status, 200);
  const saved = reportDraftHandler({ data: draft });
  assert.equal((await saved.POST(request("POST", "https://driver.example/api/driver/report-drafts", draft))).status, 200);
  assert.equal(saved.calls[0].name, "driver_report_draft_save");
  assert.equal((await saved.DELETE(request("DELETE", `https://driver.example/api/driver/report-drafts?date=${fixture.serviceDate}`))).status, 200);
  assert.equal(saved.calls.at(-1).name, "driver_report_draft_delete");
  assert.equal((await reportDraftHandler({ error: { code: "40001" } }).POST(
    request("POST", "https://driver.example/api/driver/report-drafts", draft))).status, 409);
  const checked = reportDraftHandler({ data: draft });
  assert.equal((await checked.POST(request("POST", "https://driver.example/api/driver/report-drafts",
    { draft, expected: null }))).status, 200);
  assert.equal(checked.calls[0].name, "driver_report_draft_save_checked");
  assert.equal(checked.calls[0].args.expected_draft, null);
  assert.equal((await reportDraftHandler({ error: { code: "40001" } }).POST(
    request("POST", "https://driver.example/api/driver/report-drafts", { draft, expected: null }))).status, 409);
});
test("complete report API requires a complete same-date draft and maps conflicts", async () => {
  const calls = [];
  let rpcError = null;
  const api = load("app/api/driver/report-submit/route.ts", {
    "@/lib/api-response": { jsonResponse }, "@/lib/driver/reports": reports,
    "@/lib/driver/assignment-action": { isDriverActionOrigin: r => r.headers.get("origin") === "https://driver.example" },
    "@/lib/driver/test-runtime": { isDriverPwaTestMode: () => false },
    "@/lib/driver/authorization": { requireDriver: async () => ({ response: null,
      supabase: { rpc: async (name, args) => { calls.push({ name, args }); return { data: fixture, error: rpcError }; } } }) },
  });
  const draft = { reportId: null, version: 0, serviceDate: fixture.serviceDate, assignment: "", fields: {}, stopIds: [] };
  const command = { reportId: null, expectedVersion: 0, requestId: id, draft, payload: {
    header: { serviceDate: fixture.serviceDate, vehicleNumber: "", driverName: "", passengerCount: null },
    departure: { address: "Hotel A", km: 100, departedAt: fixture.departedAt },
    return: { address: "Hotel B", km: 142.5, returnedAt: fixture.returnedAt }, stops: [],
  } };
  const submit = (body, origin = "https://driver.example") => api.POST(new Request("https://driver.example/api/driver/report-submit", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  assert.equal((await submit(command, "https://wrong.example")).status, 403);
  assert.equal((await submit({ ...command, draft: { ...draft, serviceDate: "2026-10-28" } })).status, 400);
  assert.equal((await submit({ ...command, payload: { ...command.payload, return: null } })).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await submit(command)).status, 200);
  assert.equal(calls[0].name, "driver_report_submit_complete");
  rpcError = { code: "40001" };
  assert.equal((await submit(command)).status, 409);
});
test("duty order uses Japanese dates, permits future/equal/unfinished times and never tightens historical reads", () => {
  const valid = { departedAt: "2099-12-31T23:30:00+09:00", returnedAt: "2100-01-01T00:10:00+09:00",
    header: { dutyStartDate: "2099-12-31", dutyStartTime: "23:20",
      dutyEndDate: "2100-01-01", dutyEndTime: "00:20" } };
  assert.equal(reports.reportTimeOrderError(valid), null);
  assert.equal(reports.reportTimeOrderError({ ...valid,
    header: { ...valid.header, dutyStartTime: "23:30", dutyEndTime: "00:10" } }), null);
  assert.equal(reports.reportTimeOrderError({ ...valid, returnedAt: null }), null);
  assert.equal(reports.reportTimeOrderError({ ...valid, header: null }), null);
  assert.equal(reports.reportTimeOrderError({ ...valid, header: { ...valid.header, dutyStartTime: "23:31" } }),
    reports.reportTimeErrors.PDT01);
  assert.equal(reports.reportTimeOrderError({ ...valid, header: { ...valid.header, dutyEndTime: "00:09" } }),
    reports.reportTimeErrors.PDT03);
  const screenshot = { departedAt: "2026-10-27T21:31:00+09:00", returnedAt: "2026-10-27T22:40:00+09:00",
    header: { dutyStartDate: "2026-10-27", dutyStartTime: "21:26", dutyEndDate: "2026-10-27", dutyEndTime: "22:30" } };
  assert.equal(reports.reportTimeOrderError(screenshot), reports.reportTimeErrors.PDT03);
  assert.equal(reports.reportTimeOrderError({ ...screenshot, header: { ...screenshot.header, dutyEndTime: "22:45" } }), null);
  assert.equal(reports.reportSchema.safeParse({ ...fixture, header: undefined }).success, true);
});
test("time-order SQL codes return specific safe actionable errors", async () => {
  for (const [code, message] of Object.entries(reports.reportTimeErrors)) {
    const api = handler({ error: { code, message: "private database detail" } });
    const response = await api.POST(request());
    assert.equal(response.status, 422);
    assert.equal((await response.json()).error, message);
  }
});
function request(body = checkout, origin = "https://driver.example", type = "application/json") {
  return new Request("https://driver.example/api/driver/reports", { method: "POST",
    headers: { Origin: origin, "Content-Type": type }, body: typeof body === "string" ? body : JSON.stringify(body) });
}
test("daily totals sum stop dwell times across midnight and ignore legacy manual rests", () => {
  const r = reports.reportSchema.parse({ ...fixture, stops: [
    { id, address: "Stop 1", arrivedAt: "2026-10-27T23:45:00+09:00", departedAt: "2026-10-28T00:15:00+09:00", arrivedKm: 110, departedKm: 110 },
    { id: id.replace(/1$/, "2"), address: "Stop 2", arrivedAt: "2026-10-28T01:00:00+09:00", departedAt: "2026-10-28T01:20:00+09:00", arrivedKm: 120, departedKm: 120 },
  ] });
  const totals = reports.reportTotals(r);
  assert.equal(totals.elapsedMs, 3.5 * 3600000);
  assert.equal(totals.restMs, 50 * 60000);
  assert.equal(reports.reportTotals({ ...r, stops: [] }).restMs, 0);
  assert.equal(reports.reportTotals({ ...r, stops: [r.stops[0], { ...r.stops[1], departedAt: "2026-10-28T01:30:00+09:00" }] }).restMs, 60 * 60000);
  assert.equal(totals.distance, 42.5);
  assert.equal(reports.durationLabel(totals.elapsedMs), "3小時30分");
  assert.equal(reports.durationLabel(27 * 3600000), "27小時0分");
  assert.equal(r.serviceDate, "2026-10-27");
});
test("ongoing shift and rest totals use current time and return only finalized distance", () => {
  const r = { ...fixture, returnedAt: null, returnAddress: null, returnKm: null,
    rests: [{ startedAt: "2026-10-28T00:00:00+09:00", endedAt: null }],
    stops: [{ id, address: "Ongoing", arrivedAt: "2026-10-28T01:00:00+09:00", arrivedKm: 120, departedAt: null, departedKm: null }] };
  const totals = reports.reportTotals(r, Date.parse("2026-10-28T01:15:00+09:00"));
  assert.equal(totals.elapsedMs, 135 * 60000);
  assert.equal(totals.restMs, 15 * 60000);
  assert.equal(totals.distance, null);
  assert.equal(reports.reportTotals({ ...r, stops: [{ ...r.stops[0], arrivedAt: null, arrivedKm: null }] }).restMs, 0);
});
test("manual time input is unambiguously Japanese even across year boundary", () => {
  assert.equal(reports.toJapanInput("2026-12-31T15:00:00Z"), "2027-01-01T00:00:00");
  assert.equal(reports.fromJapanInput("2027-01-01T00:00:00"), "2026-12-31T15:00:00.000Z");
  assert.equal(reports.fromJapanInput(""), null);
});

test("manual clock entry formats four digits as HH:mm", () => {
  assert.equal(reports.formatManualClock("0900"), "09:00");
  assert.equal(reports.formatManualClock("2359"), "23:59");
  assert.equal(reports.formatManualClock("09:00"), "09:00");
  assert.equal(reports.formatManualClock(""), "");
});
test("checkout commands require odometers and either a default depot or explicit location", () => {
  assert.equal(reports.reportCommandSchema.safeParse(checkout).success, true);
  assert.equal(reports.reportCommandSchema.safeParse({ ...checkout,
    payload: { useDefault: true, address: "", km: 0, departedAt: fixture.departedAt } }).success, true);
  assert.equal(reports.reportCommandSchema.safeParse({ ...checkout,
    payload: { useDefault: false, address: "x", km: 1 } }).success, false);
  assert.equal(reports.reportCommandSchema.safeParse({ ...checkout,
    payload: { ...checkout.payload, departedAt: "not-a-time" } }).success, false);
  assert.equal(reports.reportCommandSchema.safeParse({ ...checkout,
    payload: { ...checkout.payload, force: true } }).success, true);
  assert.equal(reports.reportCommandSchema.safeParse({ ...checkout,
    payload: { ...checkout.payload, force: "true" } }).success, false);
  for (const payload of [
    { useDefault: false, address: "", km: 10 },
    { useDefault: false, address: "x", km: -1 },
    { useDefault: false, address: "x", km: 0.01 },
    { useDefault: false, address: "x", km: "10" },
    { useDefault: false, address: "x", km: null },
    { useDefault: false, address: "x", km: 1, driverId: id },
    { useDefault: false, address: "x".repeat(301), km: 1 },
  ]) assert.equal(reports.reportCommandSchema.safeParse({ ...checkout, payload }).success, false);
  assert.equal(reports.reportCommandSchema.safeParse({ ...checkout, reportId: id }).success, false);
});
test("force-save migration bypasses only report sequence validation", () => {
  const migration = readFileSync(new URL("../supabase/migrations/20261120000000_driver_report_force_save.sql", import.meta.url), "utf8");
  assert.match(migration, /set_config\(''app\.driver_report_force''/);
  assert.match(migration, /not force_order and \(a<t or a>finish or n<k\)/);
  assert.match(migration, /not force_order and \(b<t or b>finish or n<k\)/);
  assert.match(migration, /return_shape_check/);
  assert.match(migration, /return_km between 0 and 9999999/);
  assert.match(migration, /Invalid force-save request/);
});
test("filled stop deletion migration removes only the empty-stop restriction", () => {
  const migration = readFileSync(new URL("../supabase/migrations/20261121000000_driver_report_delete_filled_stops.sql", import.meta.url), "utf8");
  assert.match(migration, /not force_order and n<k/);
  assert.match(migration, /not force_order and \(pending or r\.returned_at<t or r\.return_km<k\)/);
  assert.match(migration, /pending and not force_order and/);
  assert.match(migration, /when ''remove_stop'' then array\[''stopId''\]/);
  assert.match(migration, /Only empty stops can be removed/);
  assert.match(migration, /Could not allow removal of filled stops/);
});
test("returned reports can append and delete stops", () => {
  const migration = readFileSync(new URL("../supabase/migrations/20261122000000_driver_report_closed_stop_edits.sql", import.meta.url), "utf8");
  assert.match(migration, /target_action not in \(''edit_stop'',''edit_stops'',''add_stop'',''remove_stop''\)/);
  assert.match(migration, /elsif target_action=''add_stop'' then[\s\S]*app\.driver_report_force/);
  assert.match(migration, /elsif target_action=''remove_stop'' then[\s\S]*app\.driver_report_force/);
});
test("manual checkout migration stores a supplied departure time and preserves legacy RPC callers", () => {
  const migration = readFileSync(new URL("../supabase/migrations/20261119000000_driver_manual_checkout.sql", import.meta.url), "utf8");
  assert.match(migration, /''departedAt'',''header''/);
  assert.match(migration, /array_remove\(array_remove\(allowed,''header''\),''departedAt''\)/);
  assert.match(migration, /coalesce\(\(payload->>''departedAt''\)::timestamptz,stamp\)/);
});
test("every report command has a strict payload and corrections need no reason but require time offsets", () => {
  const base = { reportId: id, expectedVersion: 1, requestId: id };
  for (const [action,payload] of [
    ["add_stop", { address: "Stop" }], ["add_stop", { address: "Stop", km: 123.4 }], ["arrive", { stopId: id, km: 10 }],
    ["depart", { stopId: id, km: 10 }],
    ["return", { useDefault: false, address: "Return", km: 20 }],
    ["edit_stop", { id, address: "Stop", arrivedAt: fixture.departedAt, arrivedKm: 100,
      departedAt: null, departedKm: null }],
  ]) {
    assert.equal(reports.reportCommandSchema.safeParse({ ...base, action, payload }).success, true, action);
    assert.equal(reports.reportCommandSchema.safeParse({ ...base, action, payload: { ...payload, regionId: id } }).success, false);
  }
  for (const payload of [
    { id, address: "Stop", arrivedAt: null, arrivedKm: null, departedAt: null, departedKm: null, reason: "obsolete" },
    { id, address: "Stop", arrivedAt: "2026-10-27T12:00:00", arrivedKm: 10, departedAt: null, departedKm: null },
  ]) assert.equal(reports.reportCommandSchema.safeParse({ ...base, action: "edit_stop", payload }).success, false);
  assert.equal(reports.reportCommandSchema.safeParse({ ...base, action: "approve", payload: {} }).success, false);
  for (const action of ["rest_start", "rest_end"])
    assert.equal(reports.reportCommandSchema.safeParse({ ...base, action, payload: {} }).success, false);
  for (const payload of [
    { address: "Stop", km: 100, arrivedAt: null, departedAt: null },
    { address: "Stop", km: 100, arrivedAt: fixture.departedAt, departedAt: null },
    { address: "Stop", km: 100, arrivedAt: fixture.departedAt, departedAt: fixture.returnedAt },
  ]) assert.equal(reports.reportCommandSchema.safeParse({ ...base, action: "add_stop", payload }).success, true);
  for (const payload of [
    { address: "Stop", km: 100, arrivedAt: null, departedAt: fixture.returnedAt },
    { address: "Stop", km: 100, arrivedAt: fixture.returnedAt, departedAt: fixture.departedAt },
    { address: "Stop", arrivedAt: fixture.departedAt },
    { address: "Stop", km: 100, arrivedAt: "2026-10-27T23:00" },
  ]) assert.equal(reports.reportCommandSchema.safeParse({ ...base, action: "add_stop", payload }).success, false);
});
test("reports API denies anonymous, suspended or pending before touching RPC", async () => {
  for (const deny of [401,403,404,503]) {
    const h = handler({ deny });
    assert.equal((await h.GET(new Request("https://driver.example/api/driver/reports"))).status, deny);
    assert.equal((await h.POST(request())).status, deny);
    assert.equal(h.calls.length, 0);
  }
});
test("stop removal accepts a strict ID regardless of saved fields", async () => {
  const blank = { id, address: "", plannedKm: null, arrivedAt: null, arrivedKm: null, departedAt: null, departedKm: null };
  assert.equal(reports.isBlankReportStop(blank), true);
  for (const change of [{ address: "Filled" }, { plannedKm: 0 }, { arrivedKm: 0 }, { departedKm: 0 },
    { arrivedAt: fixture.departedAt }, { departedAt: fixture.returnedAt }])
    assert.equal(reports.isBlankReportStop({ ...blank, ...change }), false);
  const command = { reportId: id, expectedVersion: 1, requestId: id, action: "remove_stop", payload: { stopId: id } };
  const h = handler({ data: { ...fixture, stops: [], version: 2 } });
  const response = await h.POST(request(command));
  assert.equal(response.status, 200);
  assert.equal(h.calls[0].args.target_action, "remove_stop");
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls[0].args.payload)), { stopId: id });
  const denied = await handler({ error: { code: "22023" } }).POST(request(command));
  assert.equal(denied.status, 422);
  assert.match((await denied.json()).error, /无法削除该经由地/);
  for (const payload of [{}, { stopId: "bad" }, { stopId: id, driverId: id }, { stopId: id, force: true }]) {
    const invalid = handler();
    assert.equal((await invalid.POST(request({ ...command, payload }))).status, 400);
    assert.equal(invalid.calls.length, 0);
  }
});
test("reports GET rejects ownership selectors and uses strict minimal no-store output", async () => {
  for (const query of ["?driverId=x","?regionId=x","?date=2026-10-27"]) {
    const h = handler();
    assert.equal((await h.GET(new Request(`https://driver.example/api/driver/reports${query}`))).status, 400);
    assert.equal(h.calls.length, 0);
  }
  const h = handler({ data: { reports: [fixture], depot: null } });
  const response = await h.GET(new Request("https://driver.example/api/driver/reports"));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert.deepEqual(await response.json(), { reports: [fixture], depot: null, drafts: [] });
  assert.deepEqual(h.calls.map(call => call.name).sort(), ["driver_report_drafts", "driver_reports"]);
  assert.equal((await handler({ data: { reports: [{ ...fixture, profit: 10 }], depot: null } })
    .GET(new Request("https://driver.example/api/driver/reports"))).status, 500);
});
test("report writes reject cross-origin malformed oversized or privileged payloads", async () => {
  for (const [req,status] of [
    [request(checkout,"https://evil.example"),403], [request(checkout,"null"),403],
    [request(checkout,"https://driver.example","text/plain"),415],
    [request("x".repeat(4097)),413], [request("x".repeat(131073)),413], [request("{"),400],
    [request(JSON.stringify(checkout) + " ".repeat(4096)),413],
    [request({ ...checkout, driverId: id }),400],
    [request({ ...checkout, action: "return" }),400],
    [request({ ...checkout, payload: { ...checkout.payload, occurredAt: fixture.departedAt } }),400],
  ]) {
    const h = handler();
    assert.equal((await h.POST(req)).status, status);
    assert.equal(h.calls.length, 0);
  }
});
test("batch edit permits 100 full stops beyond 4096 characters and rejects invalid shapes", async () => {
  const stop = { id, address: "x".repeat(300), arrivedAt: fixture.departedAt, departedAt: fixture.returnedAt, arrivedKm: 100, departedKm: 100 };
  const command = { reportId: id, expectedVersion: 1, requestId: id, action: "edit_stops",
    payload: { stops: Array.from({ length: 100 }, (_, i) => ({ ...stop, id: `c6000000-0000-4000-8000-${String(i).padStart(12, "0")}` })) } };
  assert.ok(JSON.stringify(command).length > 4096);
  const h = handler({ data: fixture });
  assert.equal((await h.POST(request(command))).status, 200);
  assert.equal(h.calls[0].args.payload.stops.length, 100);
  for (const payload of [{ stops: [...command.payload.stops, stop] }, { stops: [{ ...stop, profit: 1 }] }, { stops: "bad" }]) {
    const invalid = handler();
    assert.equal((await invalid.POST(request({ ...command, payload }))).status, 400);
    assert.equal(invalid.calls.length, 0);
  }
});
test("report writes preserve idempotency/version and reject invalid success-shaped output", async () => {
  const h = handler({ data: fixture });
  const response = await h.POST(request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { report: fixture });
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls)), [{
    name: "driver_report_command", args: { target_report: null, expected_version: 0,
      target_request: id, target_action: "checkout", payload: checkout.payload },
  }]);
  assert.equal((await handler({ data: null }).POST(request())).status, 500);
  const timed = handler({ data: fixture });
  const payload = { address: "Timed stop", km: 110, arrivedAt: fixture.departedAt, departedAt: fixture.returnedAt };
  assert.equal((await timed.POST(request({ reportId: id, expectedVersion: 1, requestId: id, action: "add_stop", payload }))).status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(timed.calls[0].args.payload)), payload);
});
test("blank stops round-trip through write and read APIs without converting missing km to zero", async () => {
  const stop = { id, address: "", plannedKm: null, arrivedAt: null, arrivedKm: null, departedAt: null, departedKm: null };
  const report = { ...fixture, returnedAt: null, returnAddress: null, returnKm: null, stops: [stop] };
  const payload = { address: "", arrivedAt: null, departedAt: null };
  const write = handler({ data: report });
  const response = await write.POST(request({ reportId: id, expectedVersion: 1, requestId: id, action: "add_stop", payload }));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).report.stops, [stop]);
  assert.equal(Object.hasOwn(write.calls[0].args.payload, "km"), false);
  const read = await handler({ data: { reports: [report], depot: null } }).GET(new Request("https://driver.example/api/driver/reports"));
  assert.equal(read.status, 200);
  assert.deepEqual((await read.json()).reports[0].stops, [stop]);
  assert.equal(reports.reportStopSchema.safeParse({ ...stop, arrivedAt: fixture.departedAt, arrivedKm: 100 }).success, false);
});
test("report database failures return explicit conflict validation and access errors", async () => {
  for (const [code,status] of [["42501",403],["P0002",404],["40001",409],["23505",409],["22023",422],["22007",422],["22P02",422],["23514",422],["XX000",503]]) {
    const response = await handler({ error: { code } }).POST(request());
    assert.equal(response.status, status);
    assert.match(response.headers.get("Cache-Control"), /no-store/);
  }
});
test("mobile report renders departure, stops, rest controls and completed totals", () => {
  const layouts = [];
  for (const closed of [true,false]) {
    let cursor = 0;
    const r = { ...fixture,
      header: { assignmentId: id, dutyStartDate: fixture.serviceDate, dutyEndDate: "2026-10-28",
        dutyStartTime: "22:00", dutyEndTime: "02:30", vehicleNumber: "Synthetic plate",
        driverName: "Synthetic driver", passengerCount: 3 },
      orderOptions: [{ assignmentId: id, label: "Synthetic order name", vehicleNumber: "Synthetic plate" }],
      stops: [{ id: closed ? id : id.replace(/1$/, "2"), address: "Synthetic long test stop address".repeat(4),
      arrivedAt: "2026-10-28T00:00:00+09:00", arrivedKm: 120,
      departedAt: closed ? "2026-10-28T00:15:00+09:00" : null, departedKm: closed ? 120 : null }],
      returnedAt: closed ? fixture.returnedAt : null,
      returnAddress: closed ? fixture.returnAddress : null, returnKm: closed ? fixture.returnKm : null };
    const values = [{ reports: [r], depot: null }, r.id, "", "", false, false, 0, Date.parse(fixture.returnedAt),
      false, false, fixture.serviceDate, null, "", "", null, [], [], false,
      [], [], "", { serviceDate: fixture.serviceDate, vehicles: [], hasOrders: true }, "", ""];
    const runtime = require("react/jsx-runtime");
    const checkKeys = create => (type, props, ...rest) => {
      const children = [props?.children].flat(Infinity).filter(React.isValidElement);
      const keys = children.filter(child => child.key !== null).map(child => child.key);
      assert.equal(new Set(keys).size, keys.length, "Sibling component keys must be unique");
      return create(type, props, ...rest);
    };
    const Component = load("app/driver/report/report.tsx", {
      react: { ...React, useEffect() {}, useRef: v => ({ current: v }), useState: initial => {
        const index = cursor++; return [index in values ? values[index] : typeof initial === "function" ? initial() : initial, () => {}];
      } },
      "react/jsx-runtime": { ...runtime, jsx: checkKeys(runtime.jsx), jsxs: checkKeys(runtime.jsxs) },
      "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
      "@/lib/supabase/browser": {}, "@/lib/driver/orders": {}, "@/lib/driver/reports": reports,
    }).default;
    const html = renderToStaticMarkup(React.createElement(Component));
    assert.doesNotMatch(html, /<h1>|class="driver-notice"|日本時間/);
    for (const label of ["日期", "出勤点呼時間", "退勤点呼時間", "車両番号", "運転手", "客数"]) assert.ok(html.includes(`aria-label="${label}"`));
    const headerMarkup = html.match(/<form[^>]*aria-label="日報基本信息"[^>]*>([\s\S]*?)<\/form>/)[1];
    assert.deepEqual([...headerMarkup.matchAll(/aria-label="([^"]+)"/g)].map(match => match[1]),
      ["日期", "客数", "車両番号", "運転手", "出勤点呼時間", "退勤点呼時間"]);
    assert.match(headerMarkup, /class="driver-report-date-passengers"[^>]*>[\s\S]*aria-label="日期"[\s\S]*aria-label="客数"/);
    assert.match(headerMarkup, /class="driver-report-driver-fields"[^>]*>[\s\S]*aria-label="車両番号"[\s\S]*aria-label="運転手"/);
    assert.match(headerMarkup, /class="driver-report-duty-times"[^>]*>[\s\S]*aria-label="出勤点呼時間"[\s\S]*aria-label="退勤点呼時間"/);
    const reportCss = readFileSync(new URL("../app/driver/report/report.module.css", import.meta.url), "utf8");
    assert.match(reportCss, /\.dateAndPassengers,.driverFields,.dutyTimes\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
    assert.doesNotMatch(html, /出勤点呼日期|退勤点呼日期|dutyStartDate|name="dutyEndDate"/);
    assert.ok(headerMarkup.indexOf('aria-label="客数"') < headerMarkup.indexOf('aria-label="出勤点呼時間"'));
    assert.ok(headerMarkup.indexOf('aria-label="出勤点呼時間"') < headerMarkup.indexOf('aria-label="退勤点呼時間"'));
    assert.ok(headerMarkup.indexOf('aria-label="退勤点呼時間"') < html.indexOf('<tbody aria-label="出库記録">'));
    assert.ok(html.indexOf('<tbody aria-label="出库記録">') < html.indexOf('<tbody aria-label="归库記録">'));
    assert.doesNotMatch(html, /<tbody aria-label="出勤点呼">|<tbody aria-label="退勤点呼">|<h2>日報<\/h2>/);
    assert.match(html, /<section class="driver-card driver-stops driver-report-card" aria-label="日報">/);
    assert.match(html, /<caption class="driver-report-caption">乗務記録<\/caption>/);
    assert.doesNotMatch(html, /历史日報|最近及所选日報/);
    assert.ok(html.indexOf('aria-label="日報基本信息"') < html.indexOf('<table'));
    assert.ok(html.includes('class="driver-main driver-report"'));
    assert.match(html, /class="driver-report-actions" role="group" aria-label="日報保存和提交"/);
    assert.match(html, /<button[^>]*disabled=""[^>]*>保存草稿<\/button>/);
    assert.match(html, /<button[^>]*disabled=""[^>]*>提交日报<\/button>/);
    assert.match(html, /已提交/);
    assert.doesNotMatch(html, />强制保存<\/button>/);
    const reportSummary = html.match(/<section class="driver-card"><h2>本次汇総<\/h2>([\s\S]*?)<\/section>/)?.[1];
    assert.ok(reportSummary);
    assert.deepEqual([...reportSummary.matchAll(/<span>([^<]+)/g)].map(match => match[1].replace("（进行中）", "")),
      ["当日公里数", "休憩時間", "拘束時間"]);
    assert.doesNotMatch(html, /出库至归库総時长|行驶公里数/);
    assert.doesNotMatch(html, /开始休息|结束休息|休息記録|停車或等候不会自動计为休息/);
    assert.doesNotMatch(html, /休息自動按各经由地到着至出発的時长累计/);
    assert.doesNotMatch(html, /归库打卡/);
    assert.equal(html.includes("42.5 km"), closed);
    assert.doesNotMatch(html, /保存开始地点后，可在表格内继续添加经由地|不采集定位/);
    assert.ok(html.includes('class="driver-stop-table driver-sheet"'));
    assert.equal((html.match(/<table\b/g) ?? []).length, 1);
    assert.equal((html.match(/<thead>/g) ?? []).length, 1);
    const routeSection = html.match(/<section[^>]*aria-label="日報"[^>]*>([\s\S]*?)<\/section>/)?.[1];
    assert.ok(routeSection);
    assert.doesNotMatch(routeSection, /保存修改/);
    assert.doesNotMatch(routeSection, /开始新一次出库/);
    assert.match(html, /class="driver-toolbar">[\s\S]*刷新日報<\/button>[\s\S]*＋ 新建日报<\/button>/);
    assert.match(html, /刷新日報<\/button><button class="driver-link"[^>]*aria-label="新建日报"[^>]*>＋ 新建日报<\/button>/);
    assert.match(routeSection, /aria-label="追加空白经由地">/);
    assert.match(routeSection, /aria-label="削除经由地 1"[^>]*>×<\/button>/);
    assert.doesNotMatch(routeSection, /disabled=""/);
    assert.doesNotMatch(routeSection, /日報默认处于修改状态|早于上一项自動顺延/);
    assert.ok(routeSection.includes('aria-label="出库記録"'));
    assert.ok(routeSection.includes("Synthetic depot"));
    assert.ok(routeSection.includes('aria-label="经由地 1"'));
    assert.ok(routeSection.indexOf('aria-label="出库記録"') < routeSection.indexOf('aria-label="经由地 1"'));
    assert.equal(routeSection.includes('aria-label="归库記録"'), true);
    assert.equal(routeSection.includes('id="report-edit-return"'), true);
    assert.ok(routeSection.indexOf('aria-label="出库記録"') < routeSection.indexOf('aria-label="经由地 1"'));
    assert.ok(routeSection.indexOf('aria-label="经由地 1"') < routeSection.indexOf('aria-label="归库記録"'));
    assert.equal(routeSection.includes('id="report-checkout"'), false);
    const departureHtml = html.match(/<tbody aria-label="出库記録">([\s\S]*?)<\/tbody>/)[1];
    assert.equal((departureHtml.match(/<tr\b/g) ?? []).length, 1);
    assert.match(departureHtml, /data-departure/);
    assert.match(departureHtml, /scope="row" class="driver-location-label"><span>開始<br\/>地点<\/span><\/th>/);
    assert.match(departureHtml, /aria-label="開始地点地址"/);
    assert.match(departureHtml, /aria-label="出库公里表"/);
    assert.match(departureHtml, /aria-label="出库時間"/);
    assert.match(departureHtml, /data-manual-time[^>]*value="23:00"/);
    for (const label of ["归库"]) {
      const locationHtml = html.match(new RegExp(`<tbody aria-label="${label}記録">([\\s\\S]*?)</tbody>`))[1];
      assert.equal((locationHtml.match(/<tr\b/g) ?? []).length, 1);
      assert.equal((locationHtml.match(/<td\b/g) ?? []).length, 4);
      assert.match(locationHtml, /scope="row" class="driver-location-label"><span>終了<br\/>地点<\/span><\/th>/);
      assert.match(locationHtml, /aria-label="終了地点地址"/);
      assert.match(locationHtml, /aria-label="归库時間" type="text" inputMode="numeric"/);
      assert.match(locationHtml, /data-return/);
      if (!r.returnAddress) assert.match(locationHtml, /aria-label="終了地点地址"[^>]*value="車庫"/);
      assert.doesNotMatch(locationHtml, /scope="row">時間|>\d{4}-\d{2}-\d{2}/);
    }
    assert.match(html, /scope="col">地址<\/th><th scope="col">公里数<\/th><th scope="col">到着<\/th><th scope="col">出発/);
    assert.match(html, /class="driver-sheet-location"><th scope="row">经由1<\/th><td><div class="driver-stop-address"><form[^>]*>[\s\S]*?name="address"[\s\S]*?<\/form>[\s\S]*?<\/div><\/td><td class="driver-stop-km">/);
    assert.match(html, /<input(?=[^>]*name="arrivedAt")(?=[^>]*data-manual-time)(?=[^>]*inputMode="numeric")[^>]*>/);
    assert.match(html, /<input(?=[^>]*name="departedAt")(?=[^>]*data-manual-time)(?=[^>]*inputMode="numeric")[^>]*>/);
    const stopHtml = html.match(/<tbody aria-label="经由地 1">([\s\S]*?)<\/tbody>/)[1];
    assert.match(stopHtml, /aria-label="削除经由地 1"[^>]*>×<\/button>/);
    assert.equal((stopHtml.match(/type="number"/g) ?? []).length, 1);
    assert.match(stopHtml, /<input(?=[^>]*name="km")(?=[^>]*type="number")(?=[^>]*value="120")[^>]*>/);
    assert.doesNotMatch(stopHtml, /name="arrivedKm"|name="departedKm"|到着 km|出発 km/);
    assert.ok(html.includes('value="00:00"'));
    const locationRows = html.slice(html.indexOf('<tbody aria-label="出库記録">'), html.indexOf('</table>'));
    assert.doesNotMatch(locationRows, /type="(?:date|datetime-local)"/);
    assert.doesNotMatch(html.replace(/<[^>]*>/g, ""), /(?:\s|T)\d{2}:\d{2}:\d{2}/);
    assert.doesNotMatch(html, /時間打卡|本次記録：/);
    assert.doesNotMatch(html, /一键到达打卡|一键出発打卡/);
    assert.doesNotMatch(html, /保存修改/);
    assert.equal((html.match(/>提交日报<\/button>/g) ?? []).length, 1);
    assert.equal(html.includes('value="clock"'), false);
    assert.doesNotMatch(html, /填写原因|留痕|保留記録|name="reason"/);
    layouts.push(html);
  }
  if (process.env.DRIVER_REPORT_LAYOUT_FILE) {
    const css = readFileSync(new URL("../app/driver/driver.css", import.meta.url), "utf8") +
      readFileSync(new URL("../app/driver/report/report.module.css", import.meta.url), "utf8")
        .replace(/:global\(([^)]+)\)/g, "$1").replace(/\.report\b/g, ".driver-report");
    writeFileSync(process.env.DRIVER_REPORT_LAYOUT_FILE,
      `<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0}${css}</style><div class="driver-app">${layouts.join("")}</div></html>`);
  }
});


test("first and subsequent checkout use a fresh spreadsheet without mixing history", () => {
  for (const history of [false, true]) {
  let cursor = 0;
  const values = [{ reports: history ? [fixture] : [], depot: { name: "Synthetic office", address: "Synthetic default" } },
    null, "", "", false, false, 0, Date.now(), history, true, fixture.serviceDate,
    { serviceDate: fixture.serviceDate, driverName: "Linked driver", orders: [{ assignmentId: id, time: "09:00",
      pickup: "Airport", destination: "Hotel", vehicleNumber: "Linked plate", depot: { name: "Vehicle owner", address: "Owner garage" } }] }, id, "", null, [], [], false];
  const Component = load("app/driver/report/report.tsx", {
    react: { ...React, useEffect() {}, useRef: v => ({ current: v }), useState: initial => {
      const index = cursor++; return [index in values ? values[index] : typeof initial === "function" ? initial() : initial, () => {}];
    } },
    "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/supabase/browser": {}, "@/lib/driver/orders": {}, "@/lib/driver/reports": reports,
  }).default;
  const html = renderToStaticMarkup(React.createElement(Component));
  assert.match(html, /aria-label="日報"[\s\S]*<table[\s\S]*id="report-checkout"/);
  assert.equal((html.match(/<table\b/g) ?? []).length, 1);
  assert.match(html, /form="report-checkout"[^>]*name="km"|name="km"[^>]*form="report-checkout"/);
  assert.doesNotMatch(html, /Vehicle owner|Owner garage/);
  assert.match(html, /aria-label="開始地点地址"[^>]*value="車庫"/);
  assert.ok(html.includes('value="Linked driver"'));
  assert.match(html, /请选择车辆/);
  assert.doesNotMatch(html, /Linked plate/);
  assert.doesNotMatch(html, /Synthetic office|Synthetic default|type="checkbox"/);
  assert.match(html, /class="driver-report-actions" role="group" aria-label="日報保存和提交"[\s\S]*>保存草稿<\/button>[\s\S]*>提交日报<\/button>/);
  assert.doesNotMatch(html, /强制保存|name="force"/);
  const checkoutHtml = html.match(/<tbody aria-label="開始地点">[\s\S]*?<\/tbody>/)?.[0];
  assert.ok(checkoutHtml);
  assert.doesNotMatch(checkoutHtml, /<button/);
  assert.doesNotMatch(html, /保存开始地点后，可在表格内继续添加经由地。|日本時間/);
  assert.match(html, /aria-label="開始地点"[\s\S]*aria-label="開始地点地址"[\s\S]*aria-label="開始地点公里数"[\s\S]*aria-label="開始地点出発時間"/);
  assert.match(html, /<input(?=[^>]*name="departedAt")(?=[^>]*data-manual-time)[^>]*>/);
  assert.doesNotMatch(html, /出库打卡|打卡|出库記録|新经由地地址/);
  assert.doesNotMatch(html, /历史日報|最近及所选日報/);
  if (!history && process.env.DRIVER_REPORT_DEFAULTS_LAYOUT_FILE) {
    const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8").replace('@import "tailwindcss";', "");
    const reportCss = readFileSync(new URL("../app/driver/report/report.module.css", import.meta.url), "utf8")
      .replace(/\.report\b/g, ".driver-report");
    writeFileSync(process.env.DRIVER_REPORT_DEFAULTS_LAYOUT_FILE,
      `<!doctype html><html lang="zh"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}\n${reportCss}</style><body>${html}</body></html>`);
  }
  }
});

test("append stop stays inside the table and each open stop has its own delete control", () => {
  for (const count of [0, 1, 3]) {
    let cursor = 0;
    const stops = Array.from({ length: count }, (_, i) => ({ id: id.replace(/1$/, String(i + 2)),
      address: `Synthetic stop ${i}`, arrivedAt: fixture.departedAt, arrivedKm: 100,
      departedAt: fixture.returnedAt, departedKm: 100 }));
    const values = [{ reports: [{ ...fixture, returnedAt: null, stops }], depot: null },
      fixture.id, "", "", false, false, 0, Date.now(), false, false, fixture.serviceDate, null, "", "", null, [], [], false];
    const Component = load("app/driver/report/report.tsx", {
      react: { ...React, useEffect() {}, useRef: v => ({ current: v }), useState: initial => {
        const index = cursor++; return [index in values ? values[index] : typeof initial === "function" ? initial() : initial, () => {}];
      } },
      "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
      "@/lib/supabase/browser": {}, "@/lib/driver/orders": {}, "@/lib/driver/reports": reports,
    }).default;
    const html = renderToStaticMarkup(React.createElement(Component));
    assert.equal((html.match(/class="driver-stop-add"/g) ?? []).length, 1);
    assert.doesNotMatch(html, /<dialog|aria-modal/);
    assert.ok(!html.includes('aria-label="新经由地公里数"'));
    assert.match(html, /aria-label="追加空白经由地"[^>]*>＋<\/button>/);
    assert.match(html, /<\/tbody><tbody aria-label="添加经由地">/);
    assert.doesNotMatch(html, /保存修改/);
    assert.equal((html.match(/<table\b/g) ?? []).length, 1);
    if (count) {
      const groups = [...html.matchAll(/<tbody aria-label="经由地 \d+">([\s\S]*?)<\/tbody>/g)];
      assert.equal(groups.length, count);
      for (const group of groups.slice(0, -1)) assert.doesNotMatch(group[1], /class="driver-stop-add"/);
      for (const group of groups) {
        assert.equal((group[1].match(/<tr\b/g) ?? []).length, 1);
        assert.equal((group[1].match(/<td\b/g) ?? []).length, 4);
        assert.match(group[1], /name="address"[\s\S]*name="km"[\s\S]*name="arrivedAt"[\s\S]*name="departedAt"/);
        assert.match(group[1], /aria-label="削除经由地 \d+"/);
      }
      assert.ok(html.indexOf('class="driver-stop-add"') > html.indexOf(groups.at(-1)[0]));
    }
  }
});

test("filled stop can be deleted after explicit confirmation", async () => {
  const runtime = require("react/jsx-runtime");
  let StopRow;
  const captures = create => (type, props, ...rest) => {
    if (typeof type === "function" && type.name === "StopRow") StopRow = type;
    return create(type, props, ...rest);
  };
  const filled = { id, address: "Saved stop", arrivedAt: fixture.departedAt, arrivedKm: 100,
    departedAt: fixture.returnedAt, departedKm: 110 };
  const values = [{ reports: [{ ...fixture, returnedAt: null, stops: [filled] }], depot: null },
    fixture.id, "", "", false, false, 0, Date.now(), false, false, fixture.serviceDate, null, "", "", null, [], [], false];
  let cursor = 0;
  const Component = load("app/driver/report/report.tsx", {
    react: { ...React, useEffect() {}, useRef: value => ({ current: value }), useState: initial => {
      const index = cursor++; return [index in values ? values[index] : typeof initial === "function" ? initial() : initial, () => {}];
    } },
    "react/jsx-runtime": { ...runtime, jsx: captures(runtime.jsx), jsxs: captures(runtime.jsxs) },
    "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/supabase/browser": {}, "@/lib/driver/orders": {}, "@/lib/driver/reports": reports,
  }, { window: { confirm: message => { assert.match(message, /已填写内容也会削除/); return true; } } }).default;
  renderToStaticMarkup(React.createElement(Component));
  const deleted = [];
  const row = StopRow({ stop: filled, index: 0, disabled: false, saveChanges: async () => {},
    removeStop: async stopId => deleted.push(stopId), allowDelete: true });
  function find(node, predicate) {
    if (!React.isValidElement(node)) return null;
    if (predicate(node)) return node;
    return React.Children.toArray(node.props.children).map(child => find(child, predicate)).find(Boolean);
  }
  const button = find(row, node => node.type === "button" && node.props["aria-label"] === "削除经由地 1");
  assert.equal(button.props.disabled, false);
  await button.props.onClick();
  assert.deepEqual(deleted, [id]);
});

test("compact stop form uses shared save and preserves seconds and distinct odometers", async () => {
  const runtime = require("react/jsx-runtime");
  let stopComponent;
  let stopProps;
  let cursor = 0;
  const errors = [];
  const stop = { id, address: "Synthetic stop", arrivedAt: "2026-10-28T00:00:42.123456+09:00",
    arrivedKm: 120, departedAt: null, departedKm: null };
  const values = [{ reports: [{ ...fixture, stops: [stop], returnedAt: null }], depot: null },
    fixture.id, "", "", false, false, 0, Date.parse(fixture.returnedAt), false, false, fixture.serviceDate, null, "", "", null, [], [], false];
  function capture(create) {
    return (type, props, ...rest) => {
      if (typeof type === "function" && type.name === "StopRow") { stopComponent = type; stopProps = props; }
      return create(type, props, ...rest);
    };
  }
  const Component = load("app/driver/report/report.tsx", {
    react: { ...React, useEffect() {}, useRef: v => ({ current: v }),
      useState: initial => { const index = cursor++; return index < values.length ? [values[index], () => {}] :
        [typeof initial === "function" ? initial() : initial, v => errors.push(v)]; } },
    "react/jsx-runtime": { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) },
    "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/supabase/browser": {}, "@/lib/driver/orders": {}, "@/lib/driver/reports": reports,
  }, {
    FormData: class { constructor(form) { this.get = name => form.fields[name] ?? ""; } },
  }).default;
  renderToStaticMarkup(React.createElement(Component));
  const calls = [];
  const save = async (action, payload) => { calls.push({ action, payload }); return true; };
  let rows = stopComponent({ ...stopProps, save });
  function findForm(node) {
    if (!React.isValidElement(node)) return null;
    if (node.type === "form") return node;
    return React.Children.toArray(node.props.children).map(findForm).find(Boolean) ?? null;
  }
  let sharedSaves = 0;
  const form = findForm(stopComponent({ ...stopProps, saveChanges: async () => { sharedSaves++; } }));
  await form.props.onSubmit({ preventDefault() {} });
  assert.equal(sharedSaves, 1);
  const fields = { address: "Updated stop", arrivedAt: "00:00",
    km: "120", departedAt: "" };
  let currentStop = stop;
  async function submit() {
      try { await save("edit_stop", reports.stopFromForm(currentStop, { get: name => fields[name] ?? "" }, fixture.departedAt)); }
      catch { errors.push("日期時間无效"); }
  }
  await submit();
  assert.equal(calls[0].action, "edit_stop");
  assert.equal(calls[0].payload.arrivedAt, stop.arrivedAt);
  assert.equal(calls[0].payload.departedAt, null);
  assert.equal(calls[0].payload.address, "Updated stop");
  assert.equal(Object.hasOwn(calls[0].payload, "reason"), false);
  fields.departedAt = "invalid";
  await submit();
  assert.equal(calls.length, 1);
  assert.match(errors.at(-1), /日期時間无效/);
  fields.departedAt = "01:02";
  await submit();
  assert.equal(calls[1].payload.departedAt, "2026-10-27T16:02:00.000Z");
  assert.equal(calls[1].payload.arrivedKm, 120);
  assert.equal(calls[1].payload.departedKm, 120);
  rows = stopComponent({ ...stopProps, stop: { ...stop, arrivedAt: null, arrivedKm: null }, save });
  const arrivalHtml = renderToStaticMarkup(rows);
  assert.doesNotMatch(arrivalHtml, /時間打卡|本次記録：/);
  assert.equal((arrivalHtml.match(/<tr\b/g) ?? []).length, 1);
  rows = stopComponent({ ...stopProps, stop: { ...stop, departedAt: fixture.returnedAt, departedKm: 125 }, save });
  currentStop = { ...stop, departedAt: fixture.returnedAt, departedKm: 125 };
  fields.km = "125";
  fields.departedAt = "02:30";
  await submit();
  assert.equal(calls[2].payload.arrivedKm, 120);
  assert.equal(calls[2].payload.departedKm, 125);
  fields.km = "126";
  await submit();
  assert.equal(calls[3].payload.arrivedKm, 126);
  assert.equal(calls[3].payload.departedKm, 126);
  rows = stopComponent({ ...stopProps, stop: { ...stop, arrivedAt: null, arrivedKm: null, plannedKm: 130 }, save });
  currentStop = { ...stop, arrivedAt: null, arrivedKm: null, plannedKm: 130 };
  fields.km = "131"; fields.arrivedAt = ""; fields.departedAt = "";
  await submit();
  assert.equal(calls[4].payload.plannedKm, 131);
  assert.equal(calls[4].payload.arrivedKm, null);
  assert.equal(calls[4].payload.departedKm, null);
});

test("append button immediately saves an empty row without a second confirmation", async () => {
  const runtime = require("react/jsx-runtime");
  let Add;
  let cursor = 0;
  const values = [{ reports: [{ ...fixture, returnedAt: null }], depot: null },
    null, "", "", false, false, 0, Date.now(), false, false, fixture.serviceDate, null, "", "", null, [], [], false];
  const capture = create => (type, props, ...rest) => {
    if (typeof type === "function" && type.name === "AddStopForm") Add = type;
    return create(type, props, ...rest);
  };
  const Component = load("app/driver/report/report.tsx", {
    react: { ...React, useEffect() {}, useRef: v => ({ current: v }),
      useState: initial => { const index = cursor++; return [index in values ? values[index] :
        typeof initial === "function" ? initial() : initial, () => {}]; } },
    "react/jsx-runtime": { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) },
    "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/supabase/browser": {}, "@/lib/driver/orders": {}, "@/lib/driver/reports": reports,
  }).default;
  renderToStaticMarkup(React.createElement(Component));
  const calls = [];
  let accepted = false;
  const save = async (action, payload) => { calls.push({ action, payload }); return accepted; };
  function render(_error, disabled = false) { return Add({ disabled, save }); }
  function find(node, predicate) {
    if (!React.isValidElement(node)) return null;
    if (predicate(node)) return node;
    return React.Children.toArray(node.props.children).map(child => find(child, predicate)).find(Boolean);
  }
  const element = render();
  const button = find(element, node => node.type === "button" && node.props["aria-label"] === "追加空白经由地");
  assert.equal(button.props.children, "＋");
  const locked = render(undefined, true);
  assert.equal(find(locked, node => node.type === "button" && node.props["aria-label"] === "追加空白经由地").props.disabled, true);
  await button.props.onClick();
  assert.equal(calls.length, 1);
  accepted = true;
  await button.props.onClick();
  await button.props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), Array(3).fill({ action: "add_stop",
    payload: { address: "", arrivedAt: null, departedAt: null } }));
  const html = renderToStaticMarkup(render());
  assert.doesNotMatch(html, /<form|<input|确认添加|确认追加|取消追加|削除最后一条空白经由地/);
  assert.doesNotMatch(html, /保存修改/);
  assert.doesNotMatch(renderToStaticMarkup(render("Synthetic API failure")), /Synthetic API failure/);
});
