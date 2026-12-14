import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const migration = read("supabase/migrations/20270119000000_order_range_cancellation.sql");
const ids = Array.from({ length: 10 }, (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`);
const [order, region, actor, assignment, link, claim, fuel, otherRegion] = ids;
async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create schema auth;
    create function auth.uid() returns uuid language sql as $$select '${actor}'::uuid$$;
    create function public.is_staff() returns boolean language sql as $$select true$$;
    create function public.is_admin() returns boolean language sql as $$select true$$;
    create table public.profiles(id uuid,region_id uuid);
    insert into public.profiles values('${actor}','${region}');
    create table public.orders(
      id uuid primary key,region_id uuid,import_batch_id uuid,import_batch_index integer,split_group_id uuid,
      vehicle text,vehicle_plate text,date date,end_date date,off_dates date[],customer text,phone text,pickup text,
      destination text,flight_number text,time text,status text,notes text,driver text,order_source text,company text,
      sales_rep text,order_price numeric,accounting_status text,invoice_status text,invoice_sent_date date,
      deposit_method text,deposit_date date,accounting_assignee text,finance_note text,finance_by_date jsonb,last_operation jsonb);
    create table public.driver_assignments(id uuid primary key,order_id uuid,service_date date,status text,version bigint,revoked_at timestamptz);
    create table public.driver_assignment_events(id bigint generated always as identity,assignment_id uuid,actor_user_id uuid,event_type text,
      request_id uuid,expected_version bigint,result_version bigint,
      constraint driver_event_versions_check check(
        (event_type='revoked' and expected_version is null and result_version is null)
        or (event_type<>'revoked' and expected_version is not null and expected_version>0
          and result_version is not null and result_version=expected_version+1 and request_id is not null)));
    create table public.driver_historical_finance_links(id uuid primary key,order_id uuid,service_date date);
    create table public.driver_finance_claims(claim_id uuid primary key,assignment_id uuid,historical_link_id uuid,
      category text,status text,version bigint,expenses jsonb,overtime_hours numeric,reviewed_at timestamptz,reviewed_by uuid,review_note text);
    create table public.driver_daily_fuel(id uuid primary key,assignment_id uuid,historical_link_id uuid,service_date date,
      status text,version bigint,amount numeric,receipts jsonb,reviewed_at timestamptz,reviewed_by uuid,review_note text);
    create table public.admin_order_advance_items(order_id uuid,service_date date);
    create table public.order_advance_manual_amounts(order_id uuid,service_date text,value jsonb);
    create table public.order_fuel_manual_amounts(order_id uuid,service_date text,value jsonb);
    create table public.claim_history(before_data jsonb,after_data jsonb);
    create function public.capture_claim() returns trigger language plpgsql as $$begin
      insert into public.claim_history values(to_jsonb(old),to_jsonb(new)); return new; end$$;
    create trigger capture_claim after update on public.driver_finance_claims for each row execute function public.capture_claim();
    insert into public.orders(id,region_id,date,end_date,off_dates,customer,finance_by_date,last_operation,order_price)
      values('${order}','${region}','2026-12-21','2026-12-24','{}','Test',
       '{"2026-12-21":{"dailyFare":100,"driverWage":500},"2026-12-23":{"dailyFare":200,"driverWage":700}}',
       '{"at":"2026-12-14T01:00:00Z"}',300);
    insert into public.driver_assignments values('${assignment}','${order}','2026-12-23','completed',5,null);
    insert into public.driver_assignment_events(assignment_id,actor_user_id,event_type,request_id,expected_version,result_version)
      values('${assignment}','${actor}','completed','${ids[9]}',4,5);
    insert into public.driver_historical_finance_links values('${link}','${order}','2026-12-24');
  `);
  await db.exec(read("supabase/migrations/20270104000000_order_save_version_guard.sql"));
  await db.exec(migration);
  const query = async (sql, args = []) => (await db.query(sql, args)).rows;
  const scalar = async (sql, args = []) => (await query(sql, args))[0].result;
  const current = () => scalar("select to_jsonb(o) as result from public.orders o where id=$1", [order]);
  const preview = () => scalar("select public.order_date_range_preview($1,'2026-12-21','2026-12-22') as result", [order]);
  const entry = async () => {
    const o = await current();
    return { row: { ...o, end_date: "2026-12-22", finance_by_date: { "2026-12-21": o.finance_by_date["2026-12-21"] }, order_price: 100 },
      exists: true, version: o.last_operation };
  };
  const save = async (token, value) => scalar("select public.save_order_date_range($1,$2) as result",
    [JSON.stringify(value ?? await entry()), token]);
  const pending = async (historical = false) => db.query(`insert into public.driver_finance_claims
    (claim_id,assignment_id,historical_link_id,category,status,version,expenses,overtime_hours)
    values($1,$2,$3,'company','pending',1,$4,0)`,
  [claim, historical ? null : assignment, historical ? link : null, JSON.stringify([{ id: ids[8], type: "company", detail: "Parking", amount: 1500, receipts: ["keep/receipt.jpg"] }])]);
  return { db, query, scalar, current, preview, entry, save, pending };
}

test("shortening revokes completed dispatches and cancels live/historical pending claims atomically while retaining receipts and execution history", async t => {
  for (const historical of [false, true]) {
    const f = await fixture(t);
    await f.pending(historical);
    await f.db.exec(`insert into public.driver_daily_fuel(id,historical_link_id,service_date,status,version,amount,receipts)
      values('${fuel}','${link}','2026-12-24','pending',1,600,'["keep/fuel.jpg"]');`);
    const preview = await f.preview();
    assert.deepEqual(preview.blockers, []);
    assert.equal(preview.claims[0].amount, 1500);
    assert.equal(preview.assignments[0].status, "completed");
    const entry = await f.entry();
    await f.save(preview.token, entry);
    const after = await f.current();
    assert.equal(after.end_date, "2026-12-22");
    assert.equal(after.order_price, 100);
    assert.deepEqual(after.finance_by_date, entry.row.finance_by_date);
    const [dispatch] = await f.query("select * from public.driver_assignments");
    assert.equal(dispatch.status, "revoked");
    assert.equal(dispatch.version, 6);
    assert.deepEqual((await f.query("select event_type from public.driver_assignment_events order by id")).map(x => x.event_type),
      ["completed", "revoked"]);
    const [c] = await f.query("select * from public.driver_finance_claims");
    assert.equal(c.status, "rejected");
    assert.equal(c.version, 2);
    assert.equal(c.reviewed_by, actor);
    assert.deepEqual(c.expenses[0].receipts, ["keep/receipt.jpg"]);
    const [history] = await f.query("select * from public.claim_history");
    assert.equal(history.before_data.status, "pending");
    assert.deepEqual(history.before_data.expenses, history.after_data.expenses);
    const [fuelClaim] = await f.query("select * from public.driver_daily_fuel");
    assert.equal(fuelClaim.status, "rejected");
    assert.deepEqual(fuelClaim.receipts, ["keep/fuel.jpg"]);
  }
});

test("new or changed pending submissions invalidate confirmation even if the order version is unchanged", async t => {
  const f = await fixture(t);
  const preview = await f.preview();
  await f.pending();
  await assert.rejects(f.save(preview.token), /ORDER_RANGE_CHANGED/);
  const refreshed = await f.preview();
  await f.db.exec("update public.driver_finance_claims set version=version+1");
  await assert.rejects(f.save(refreshed.token), /ORDER_RANGE_CHANGED/);
  assert.equal((await f.current()).end_date, "2026-12-24");
  assert.equal((await f.query("select status from public.driver_assignments"))[0].status, "completed");
  assert.equal((await f.query("select status from public.driver_finance_claims"))[0].status, "pending");
});

test("approved claims/fuel, confirmed items and nonzero manual accounts cannot be discarded even with a fresh token", async t => {
  const cases = [
    `insert into public.driver_finance_claims(claim_id,assignment_id,category,status,version,expenses,overtime_hours)
      values('${claim}','${assignment}','trip','approved',1,'[]',0)`,
    `insert into public.driver_daily_fuel(id,assignment_id,service_date,status,version,amount)
      values('${fuel}','${assignment}','2026-12-23','approved',1,600)`,
    `insert into public.admin_order_advance_items values('${order}','2026-12-23')`,
    `insert into public.order_fuel_manual_amounts values('${order}','2026-12-23','500')`,
    `update public.orders set finance_by_date=jsonb_set(finance_by_date,'{2026-12-23,fuelCost}','700')`,
  ];
  for (const sql of cases) {
    const f = await fixture(t);
    await f.db.exec(sql);
    const preview = await f.preview();
    assert.ok(preview.blockers.length > 0);
    await assert.rejects(f.save(preview.token), /ORDER_RANGE_BOOKED/);
    assert.equal((await f.current()).end_date, "2026-12-24");
    assert.equal((await f.query("select status from public.driver_assignments"))[0].status, "completed");
  }
});

test("stale versions, invalid payloads, staff/region violations and downstream save errors leave cancellations uncommitted", async t => {
  const f = await fixture(t);
  await f.pending();
  const preview = await f.preview();
  const entry = await f.entry();
  await assert.rejects(f.save(preview.token, { ...entry, version: null }), /Order changed/);
  await assert.rejects(f.save(null), /ORDER_RANGE_CHANGED/);
  await assert.rejects(f.save(preview.token, { ...entry, row: { ...entry.row, region_id: otherRegion } }), /Order unavailable/);
  await assert.rejects(f.save(preview.token, { ...entry, row: { ...entry.row, finance_by_date: (await f.current()).finance_by_date } }), /Excluded daily/);
  await f.db.exec("create or replace function public.is_admin() returns boolean language sql as $$select false$$");
  assert.ok((await f.preview()).blockers.some(x => x.reason.includes("管理员")));
  await assert.rejects(f.save(preview.token), /ORDER_RANGE_BOOKED/);
  await f.db.exec(`update public.profiles set region_id='${otherRegion}'`);
  await assert.rejects(f.preview(), /Order unavailable/);
  await assert.rejects(f.save(preview.token), /Order unavailable/);
  await f.db.exec("create or replace function public.is_admin() returns boolean language sql as $$select true$$");
  await f.db.exec(`create function public.reject_save() returns trigger language plpgsql as $$begin raise exception 'Downstream rejected'; end$$;
    create trigger reject_save before update on public.orders for each row execute function public.reject_save();`);
  await assert.rejects(f.save(preview.token), /Downstream rejected/);
  assert.equal((await f.query("select status from public.driver_finance_claims"))[0].status, "pending");
  assert.equal((await f.query("select status from public.driver_assignments"))[0].status, "completed");
  assert.equal((await f.query("select count(*)::int as count from public.driver_assignment_events"))[0].count, 1);
});

function client(body, options = {}) {
  const compiled = { exports: {} };
  const source = ts.transpileModule(read("lib/order-date-range.ts"), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  vm.runInNewContext(source, { module: compiled, exports: compiled.exports, require: createRequire(import.meta.url), URLSearchParams,
    fetch: async () => Response.json(body, { status: options.status ?? 200 }) });
  return compiled.exports;
}
test("the range save keeps caller RLS and authenticated trigger context instead of bypassing normal order writes", async t => {
  const f = await fixture(t);
  const preview = await f.preview(), entry = await f.entry();
  await f.db.exec(`grant usage on schema auth to authenticated;
    grant select,update on public.orders to authenticated;
    create table public.write_context(actor text);
    grant insert on public.write_context to authenticated;
    create function public.capture_context() returns trigger language plpgsql as $$begin
      insert into public.write_context values(current_user); return new; end$$;
    create trigger write_context after update on public.orders for each row execute function public.capture_context();
    alter table public.orders enable row level security;
    create policy accessible on public.orders to authenticated using(true) with check(region_id='${region}');
    set role authenticated;`);
  await f.save(preview.token, entry);
  await f.db.exec("reset role");
  assert.deepEqual(await f.query("select actor from public.write_context"), [{ actor: "authenticated" }]);
  const other = await fixture(t);
  const otherPreview = await other.preview(), otherEntry = await other.entry();
  await other.db.exec(`grant usage on schema auth to authenticated;
    grant select,update on public.orders to authenticated;
    alter table public.orders enable row level security;
    create policy denied on public.orders to authenticated using(false);
    set role authenticated;`);
  await assert.rejects(other.save(otherPreview.token, otherEntry), /Order changed/);
  await other.db.exec("reset role");
  assert.equal((await other.current()).end_date, "2026-12-24");
  assert.equal((await other.query("select status from public.driver_assignments"))[0].status, "completed");
});
const preview = { orderId: order, startDate: "2026-12-21", endDate: "2026-12-22", token: "a".repeat(32),
  assignments: [{ id: assignment, date: "2026-12-23", status: "completed", version: 5 }],
  claims: [{ id: claim, date: "2026-12-23", category: "company", status: "pending", version: 1, amount: 1500, hours: 0 }],
  fuels: [], blockers: [] };
test("client requires separate dispatch and pending-claim confirmations, rejects mismatches and explains booked blockers", async () => {
  for (const cancelAt of [0, 1, -1]) {
    const messages = [];
    const result = await client(preview).confirmOrderDateRange(order, preview.startDate, preview.endDate, message => {
      messages.push(message);
      return messages.length - 1 !== cancelAt;
    });
    assert.equal(result === null, cancelAt !== -1);
    assert.equal(messages.length, cancelAt === 0 ? 1 : 2);
    assert.match(messages[0], /2026-12-23.*已完成/);
    if (messages[1]) assert.match(messages[1], /额外确认.*[\s\S]*1,500 JPY/);
  }
  const blocked = client({ ...preview, blockers: [{ date: "2026-12-23", reason: "已入账申报" }] });
  await assert.rejects(blocked.confirmOrderDateRange(order, preview.startDate, preview.endDate,
    () => { throw Error("Must not confirm booked data"); }), /2026-12-23：已入账申报/);
  await assert.rejects(client({ ...preview, orderId: ids[9] }).confirmOrderDateRange(order, preview.startDate, preview.endDate, () => true), /不匹配/);
  await assert.rejects(client({ error: "需要后台员工身份。" }, { status: 403 }).confirmOrderDateRange(order, preview.startDate, preview.endDate, () => true), /需要后台/);
});
