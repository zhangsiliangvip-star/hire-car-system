import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const read = name => readFileSync(new URL(`../supabase/migrations/${name}.sql`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const pwa = read("20261104000000_driver_pwa");
const historical = read("20261115000000_driver_historical_finance");
function definition(source, name) {
  const starts = [...source.matchAll(new RegExp(`create (?:or replace )?function public\\.${name}\\(`, "g"))];
  const start = starts.at(-1)?.index;
  assert.notEqual(start, undefined, name);
  return source.slice(start, source.indexOf("$$;", source.indexOf("as $$", start)) + 3);
}
const ids = Array.from({ length: 20 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);
const [driver, region, order, assignment, link, otherOrder, otherAssignment, expenseId] = ids;
const date = "2026-10-01";

async function fixture(t, { reviewWorkflow = false, reviewFix = true, serviceDate = date } = {}) {
  const date = serviceDate;
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated;
    create schema auth; create schema storage;
    create function auth.uid() returns uuid language sql as $$select '${driver}'::uuid$$;
    create table storage.objects(bucket_id text,name text);
    create table public.drivers(id uuid,region_id uuid,name text);
    create table public.driver_auth_links(driver_id uuid);
    create table public.orders(id uuid primary key,region_id uuid,status text,date date,end_date date,off_dates date[],driver text,finance_by_date jsonb);
    create table public.driver_assignments(id uuid primary key,order_id uuid,driver_id uuid,region_id uuid,status text,service_date date);
    create table public.driver_historical_finance_links(id uuid primary key,order_id uuid,driver_id uuid,region_id uuid,service_date date);
    create table public.driver_finance_claims(
      claim_id uuid primary key default gen_random_uuid(),assignment_id uuid,historical_link_id uuid,
      driver_id uuid,region_id uuid,category text,status text,version bigint default 1,
      expenses jsonb,overtime_hours numeric,baseline jsonb,request_id uuid,
      submitted_at timestamptz default now(),review_note text default '',reviewed_at timestamptz,reviewed_by uuid);
    create unique index driver_finance_claim_assignment_category_key on public.driver_finance_claims(assignment_id,category) where assignment_id is not null;
    create unique index driver_finance_claim_historical_category_key on public.driver_finance_claims(historical_link_id,category) where historical_link_id is not null;
    create table public.driver_daily_fuel(id uuid primary key default gen_random_uuid(),driver_id uuid,region_id uuid,
      service_date date,assignment_id uuid,baseline jsonb,status text,
      amount bigint constraint driver_daily_fuel_amount_check check(amount between 1 and 99999999999999),
      receipts jsonb,request_id uuid,version bigint default 1,submitted_at timestamptz default now(),
      review_note text default '',reviewed_at timestamptz,reviewed_by uuid,unique(driver_id,service_date));
    create table public.driver_finance_events(assignment_id uuid,actor_id uuid,snapshot jsonb);
    create table public.driver_daily_fuel_events(fuel_id uuid,actor_id uuid,snapshot jsonb);
    create function public.driver_identity() returns table(driver_id uuid,region_id uuid,driver_name text)
      language sql as $$select '${driver}'::uuid,'${region}'::uuid,'Test Driver'::text$$;
    create function public.driver_historical_orders(day date) returns table(order_id uuid,service_date date)
      language sql as $$select '${order}'::uuid,day$$;
    create function public.is_admin() returns boolean language sql as $$select false$$;
    create function public.driver_finance_category_baseline(f jsonb,category text) returns jsonb language sql as $$
      select case category when 'company' then jsonb_build_object('driverAdvanceCompanyReport',f->'driverAdvanceCompanyReport')
      when 'trip' then jsonb_build_object('driverAdvanceTripReport',f->'driverAdvanceTripReport')
      else jsonb_build_object('driverOvertimeHours',f->'driverOvertimeHours','driverOvertimeRate',f->'driverOvertimeRate') end$$;
    create function public.driver_finance_claim_json(c public.driver_finance_claims) returns jsonb language sql as $$select to_jsonb(c)$$;
    create function public.driver_daily_fuel_json(f public.driver_daily_fuel) returns jsonb language sql as $$select to_jsonb(f)$$;
    insert into public.drivers values('${driver}','${region}','Test Driver');
    insert into public.driver_auth_links values('${driver}');
    insert into public.orders values('${order}','${region}','予約','${date}','${date}','{}','Test Driver',
      '{"${date}":{"fuelCost":2000,"driverAdvanceCompanyReport":100,"driverAdvanceTripReport":200,"fixedWage":5000,"driverOvertimeRate":1500,"overtimeRequestRate":2000},"2026-10-02":{"fuelCost":99}}'),
      ('${otherOrder}','${region}','予約','${date}','${date}','{}','Test Driver','{"${date}":{"fuelCost":500}}');
    insert into public.driver_assignments values('${assignment}','${order}','${driver}','${region}','assigned','${date}'),
      ('${otherAssignment}','${otherOrder}','${driver}','${region}','assigned','${date}');
    insert into public.driver_historical_finance_links values('${link}','${order}','${driver}','${region}','${date}');
  `);
  await db.exec(definition(pwa, "record_driver_finance_event"));
  await db.exec(definition(pwa, "record_driver_daily_fuel_event"));
  await db.exec(definition(pwa, "driver_finance_data").replace("a.status='completed'", "a.status<>'revoked'"));
  await db.exec(`create trigger driver_finance_event after insert or update on public.driver_finance_claims
    for each row execute function public.record_driver_finance_event();
    create trigger driver_daily_fuel_event after insert or update on public.driver_daily_fuel
    for each row execute function public.record_driver_daily_fuel_event();`);
  await db.exec(definition(pwa, "submit_driver_finance").replace("a.status<>'completed'", "a.status='revoked'")
    .replace("on conflict(assignment_id,category) do update", "on conflict(assignment_id,category) where assignment_id is not null do update"));
  await db.exec(definition(historical, "submit_driver_historical_finance").replace(/\n/g, "\r\n"));
  await db.exec(definition(historical, "driver_historical_finance_data"));
  await db.exec(definition(pwa, "submit_driver_daily_fuel").replace("a.status<>'completed'", "a.status='revoked'"));
  await db.exec(definition(historical, "can_access_driver_receipt"));
  await db.exec(definition(pwa, "has_driver_fuel_day").replace("a.status='completed'", "a.status<>'revoked'"));
  await db.exec(definition(pwa, "can_access_driver_fuel_receipt"));
  await db.exec(read("20261129000000_driver_expenses_direct_posting"));
  await db.exec(read("20261130000000_driver_finance_revisions"));
  await db.exec(read("20261201000000_driver_overtime_direct_posting"));
  await db.exec(`create table public.profiles(id uuid,region_id uuid);
    insert into public.profiles values('${driver}','${region}');
    create function public.is_staff() returns boolean language sql as $$select true$$;`);
  await db.exec(read("20261202000000_staff_advance_category_switch"));
  await db.exec(read("20261203000000_staff_advance_item_switch"));
  await db.exec(read("20261204000000_staff_advance_item_delete"));
  await db.exec(read("20261211000000_future_driver_advance_prefill"));
  await db.exec(read("20261212000000_driver_finance_order_names"));
  await db.exec(read("20261216000000_staff_advance_conflict_codes"));
  if (reviewWorkflow) {
    await db.exec(definition(historical, "review_driver_finance"));
    await db.exec(read("20261218000000_advance_review_submissions"));
    await db.exec(read("20261219000000_admin_advance_edit"));
    await db.exec(`alter table public.orders add column customer text not null default 'Test order',
      add column pickup text not null default 'A', add column destination text not null default 'B',
      add column vehicle text not null default 'Car', add column vehicle_plate text not null default '123';`);
    await db.exec(read("20261220000000_order_advance_export"));
    await db.exec(read("20261221000000_pending_advance_switch"));
    await db.exec(read("20261217000000_admin_advance_permissions"));
    await db.exec(read("20261222000000_advance_multi_claim_safety"));
    if (reviewFix) await db.exec(read("20270107000000_advance_review_active_assignments"));
    await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select true$$");
  }
  let sequence = 100;
  const request = () => `00000000-0000-4000-8000-${String(sequence++).padStart(12, "0")}`;
  const scalar = async (sql, args = []) => (await db.query(sql, args)).rows[0].value;
  const day = (target = order) => scalar("select finance_by_date->$2 as value from public.orders where id=$1", [target, date]);
  function advance({ category = "company", amount = 1500, version = 0, key = request(), history = false, hours = 0, receipts = [] } = {}) {
    const expenses = category === "overtime" || amount === 0 ? [] : [{ id: expenseId, type: category, detail: "Test", amount, receipts }];
    return scalar(`select public.${history ? "submit_driver_historical_finance" : "submit_driver_finance"}($1,$2,$3,$4,$5,$6) as value`,
      [history ? link : assignment, category, version, key, JSON.stringify(expenses), hours]);
  }
  function fuel({ amount = 6000, version = 0, key = request(), target = assignment, receipts = [] } = {}) {
    return scalar("select public.submit_driver_daily_fuel($1,$2,$3,$4,$5,$6) as value",
      [date, target, version, key, amount, JSON.stringify(receipts)]);
  }
  return { db, scalar, day, advance, fuel, request };
}

test("empty live and historical pending advances withdraw without changing booked finance", async t => {
  for (const history of [false, true]) {
    const { db, advance, day, scalar, request } = await fixture(t, { reviewWorkflow: true });
    await db.exec(read("20270118000000_empty_advance_withdrawal"));
    await assert.rejects(advance({ history, amount: 0 }), /Invalid category payload/);
    const pending = await advance({ history });
    const before = await day();
    const key = request();
    const withdrawn = await advance({ history, amount: 0, version: pending.version, key });
    assert.equal(withdrawn.status, "rejected");
    assert.equal(withdrawn.version, pending.version + 1);
    assert.deepEqual(withdrawn.expenses, []);
    assert.deepEqual(await day(), before);
    assert.deepEqual(await advance({ history, amount: 0, version: pending.version, key }), withdrawn);
    await assert.rejects(advance({ history, amount: 0, version: pending.version }), /changed/);
    assert.ok(await scalar("select count(*)::int as value from public.driver_finance_events where snapshot->>'status'='pending'") > 0);
    const resubmitted = await advance({ history, amount: 500, version: withdrawn.version });
    assert.equal(resubmitted.status, "pending");
    assert.equal(resubmitted.expenses[0].amount, 500);
    await assert.rejects(advance({ history, amount: 0, version: withdrawn.version }), /changed/);
  }
});

test("administrators close only empty unbooked pending advances with an exact version", async t => {
  const { db, scalar, advance, day } = await fixture(t, { reviewWorkflow: true });
  await db.exec(read("20270118000000_empty_advance_withdrawal"));
  const pending = await advance();
  const close = version => scalar("select public.close_empty_driver_advance($1,$2) as value", [pending.claimId, version]);
  const before = await day();
  await assert.rejects(close(pending.version), /Empty pending claim changed/);
  await db.query("update public.driver_finance_claims set expenses='[]'::jsonb where claim_id=$1", [pending.claimId]);
  await assert.rejects(close(pending.version + 1), /Empty pending claim changed/);
  await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select false$$");
  await assert.rejects(close(pending.version), /Admin required/);
  await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select true$$");
  const closed = await close(pending.version);
  assert.equal(closed.status, "rejected");
  assert.equal(closed.version, pending.version + 1);
  assert.deepEqual(await day(), before);
  await assert.rejects(close(closed.version), /Empty pending claim changed/);
  await db.query("update public.driver_finance_claims set status='approved' where claim_id=$1", [pending.claimId]);
  await assert.rejects(close(closed.version), /Empty pending claim changed/);
  const overtime = await advance({ category: "overtime", hours: 0 });
  await assert.rejects(scalar("select public.close_empty_driver_advance($1,$2) as value",
    [overtime.claimId, overtime.version]), /Empty pending claim changed/);
});

test("live and historical finance projections include order names", async t => {
  const { scalar } = await fixture(t);
  const live = await scalar("select pg_get_functiondef('public.driver_finance_data_v2(text)'::regprocedure) as value");
  const historical = await scalar("select pg_get_functiondef('public.driver_historical_finance_data_v2(text)'::regprocedure) as value");
  assert.match(live, /'orderName',o\.customer/);
  assert.match(historical, /'orderName',h\.order_name/);
  assert.doesNotMatch(await scalar("select pg_get_functiondef('public.driver_finance_data(text)'::regprocedure) as value"),
    /'orderName',o\.customer/);
});

test("advance mutation RPCs require an administrator, even for regional staff", async t => {
  const { db, scalar, advance, day } = await fixture(t);
  const claim = await advance();
  await db.exec(read("20261217000000_admin_advance_permissions"));
  const before = await day();
  await assert.rejects(scalar("select public.staff_switch_advance_item($1,$2,$3,$4,'trip',$5) as value",
    [order, date, claim.claim_id, claim.version, expenseId]), /Admin required/);
  await assert.rejects(scalar("select public.staff_delete_advance_item($1,$2,$3,$4,$5) as value",
    [order, date, claim.claim_id, claim.version, expenseId]), /Admin required/);
  assert.deepEqual(await day(), before);
  await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select true$$");
  await scalar("select public.staff_delete_advance_item($1,$2,$3,$4,$5) as value",
    [order, date, claim.claim_id, claim.version, expenseId]);
  assert.equal((await day()).driverAdvanceCompanyReport, 100);
});

test("pending review list includes live and historical advances for the service month and requires admin", async t => {
  const { db, scalar, advance } = await fixture(t, { reviewWorkflow: true });
  await db.exec(read("20261223000000_historical_advance_review_list"));
  const live = await advance();
  const historicalClaim = await advance({ history: true });
  const list = month => scalar("select public.admin_order_finance_pending($1) as value", [month]);
  const pending = await list("2026-10");
  assert.equal(pending.length, 2);
  assert.deepEqual(new Set(pending.map(row => row.claim.claimId)), new Set([live.claimId, historicalClaim.claimId]));
  assert.equal(pending.find(row => row.claim.claimId === historicalClaim.claimId).claim.historical, true);
  assert.deepEqual(await list("2026-11"), []);
  await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select false$$");
  await assert.rejects(list("2026-10"), /Administrator required/);
});

test("partial advance approval books only selected items and leaves a versioned pending claim", async t => {
  const { db, scalar, advance, day } = await fixture(t, { reviewWorkflow: true });
  await db.exec("alter table public.driver_finance_claims add column legacy_unverified boolean not null default false");
  await db.exec(read("20270116000000_partial_advance_review"));
  const claim = await advance();
  const secondId = ids[8];
  const firstReceipt = `${driver}/${assignment}/company/${expenseId}.jpg`;
  const secondReceipt = `${driver}/${assignment}/company/${secondId}.jpg`;
  const secondItem = { id: secondId, type: "company", detail: "Toll", amount: 700, receipts: [secondReceipt] };
  await db.query("update public.driver_finance_claims set expenses=jsonb_set(expenses,'{0,receipts}',$3::jsonb) || $2::jsonb where claim_id=$1",
    [claim.claimId, JSON.stringify([secondItem]), JSON.stringify([firstReceipt])]);
  const approve = (version, claimId, items) => scalar(
    "select public.review_driver_advance_items($1,'company',$2,'',$3,$4::uuid[]) as value",
    [assignment, version, claimId, items]);
  await assert.rejects(approve(claim.version, claim.claimId, [expenseId, expenseId]), /Invalid selection/);
  await assert.rejects(approve(claim.version, claim.claimId, [ids[9]]), /Expenses changed/);
  assert.equal((await day()).driverAdvanceCompanyReport, 100);
  await db.query("update public.orders set finance_by_date=jsonb_set(finance_by_date, $2, '101'::jsonb) where id=$1",
    [order, [date, "driverAdvanceCompanyReport"]]);
  await assert.rejects(approve(claim.version, claim.claimId, [expenseId]), /finance\/driver changed/);
  assert.equal(await scalar("select jsonb_array_length(expenses) as value from public.driver_finance_claims where claim_id=$1", [claim.claimId]), 2);
  await db.query("update public.orders set finance_by_date=jsonb_set(finance_by_date, $2, '100'::jsonb) where id=$1",
    [order, [date, "driverAdvanceCompanyReport"]]);
  const result = await approve(claim.version, claim.claimId, [expenseId]);
  assert.equal(result.claim.status, "approved");
  assert.deepEqual(result.claim.expenses.map(item => item.id), [expenseId]);
  assert.deepEqual(result.claim.expenses[0].receipts, [firstReceipt]);
  assert.equal(result.pendingClaim.status, "pending");
  assert.deepEqual(result.pendingClaim.expenses, [secondItem]);
  assert.equal(result.pendingClaim.version, claim.version + 1);
  assert.equal((await day()).driverAdvanceCompanyReport, 1600);
  await assert.rejects(approve(claim.version, claim.claimId, [expenseId]), /Pending claim changed/);
  const last = await approve(result.pendingClaim.version, result.pendingClaim.claimId, [secondId]);
  assert.equal(last.pendingClaim, null);
  assert.equal((await day()).driverAdvanceCompanyReport, 2300);
  await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select false$$");
  await assert.rejects(approve(claim.version, claim.claimId, [expenseId]), /Admin required/);
});

test("advance history preserves exact before/after snapshots and marks ambiguous legacy records", async t => {
  const { db, scalar, advance } = await fixture(t, { reviewWorkflow: true });
  await db.exec(`alter table public.driver_finance_events add column id uuid default gen_random_uuid(),
    add column historical_link_id uuid, add column occurred_at timestamptz default now();
    alter table public.driver_auth_links add column user_id uuid, add column region_id uuid;
    update public.driver_auth_links set user_id='${driver}',region_id='${region}';
    alter table public.profiles add column full_name text, add column email text;
    update public.profiles set full_name='Test Admin',email='admin@example.invalid';`);
  const original = await advance();
  await db.exec(read("20261224000000_advance_review_history"));
  const edited = await scalar("select public.admin_edit_advance_item($1,$2,$3,$4,$5,$6,$7) as value",
    [order, date, original.claimId, original.version, expenseId, "Corrected", 2100]);
  await scalar("select public.review_driver_advance($1,'company',$2,'approved','',$3) as value",
    [assignment, edited.claim.version, original.claimId]);
  const history = () => scalar("select public.admin_advance_history('2026-10',$1,1) as value", [region]);
  let result = await history();
  assert.equal(result.rows.length, 3);
  const edit = result.rows.find(row => row.after.version === 2);
  assert.equal(edit.beforeKnown, true);
  assert.equal(edit.before.items[0].amount, 1500);
  assert.equal(edit.after.items[0].amount, 2100);
  assert.equal(edit.after.items[0].detail, "Corrected");
  assert.equal(edit.actor, "Test Admin");
  assert.equal(edit.actorHistorical, false);
  const approval = result.rows.find(row => row.after.version === 3);
  assert.equal(approval.before.status, "pending");
  assert.equal(approval.after.status, "approved");
  assert.equal(result.rows.find(row => row.after.version === 1).beforeKnown, false);
  assert.equal((await scalar("select public.admin_advance_history('2026-11',$1,1) as value", [region])).rows.length, 0);
  await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select false$$");
  await assert.rejects(history(), /Administrator required/);

  await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select true$$");
  await db.exec(`update public.driver_finance_events set before_captured=false, before_snapshot=null
    where snapshot->>'version'='2';
    insert into public.driver_finance_events(assignment_id,actor_id,snapshot,occurred_at)
    select assignment_id,actor_id,snapshot,occurred_at from public.driver_finance_events
    where snapshot->>'version'='1' limit 1;`);
  result = await history();
  assert.equal(result.rows.find(row => row.after.version === 2).beforeKnown, false);
});

test("historical confirmation preserves booked amounts and protects unverified claims", async t => {
  const { db, scalar, day, advance, fuel, request } = await fixture(t, { reviewWorkflow: true });
  await db.exec(`alter table public.driver_finance_events add column id uuid default gen_random_uuid(),
    add column historical_link_id uuid, add column occurred_at timestamptz default now();
    alter table public.driver_auth_links add column user_id uuid, add column region_id uuid;
    update public.driver_auth_links set user_id='${driver}',region_id='${region}';
    alter table public.profiles add column full_name text, add column email text;
    update public.profiles set full_name='Test Admin',email='admin@example.invalid';`);
  await db.exec(read("20261224000000_advance_review_history"));
  const original = await advance({ amount: 50 });
  const historical = await advance({ history: true, category: "trip", amount: 200 });
  const overtime = await advance({ category: "overtime", hours: 2 });
  const originalFuel = await fuel({ amount: 600 });
  await db.exec(`update public.driver_daily_fuel set status='pending' where id='${originalFuel.id}';
    update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},fuelCost}','100'::jsonb) where id='${order}';
    insert into public.driver_assignments values('${ids[8]}','${order}','${driver}','${region}','assigned','2026-12-01');
    insert into public.driver_assignments values('${ids[9]}','${order}','${driver}','${region}','assigned','2026-11-30');
    insert into public.driver_finance_claims(assignment_id,driver_id,region_id,category,status,expenses,overtime_hours,baseline,request_id)
     values('${ids[8]}','${driver}','${region}','company','pending','[]',0,'{}','${request()}');
    insert into public.driver_finance_claims(assignment_id,driver_id,region_id,category,status,expenses,overtime_hours,baseline,request_id)
     values('${ids[9]}','${driver}','${region}','company','pending','[]',0,'{}','${request()}');
    insert into public.driver_daily_fuel(driver_id,region_id,service_date,assignment_id,baseline,status,amount,receipts,request_id)
     values('${driver}','${region}','2026-12-01','${ids[8]}','{}','pending',900,'[]','${request()}');
    create or replace function auth.uid() returns uuid language sql as $$select null::uuid$$;`);
  const before = await day();
  await db.exec(read("20261225000000_historical_advance_confirmation"));
  assert.deepEqual(await day(), before);
  for (const id of [original.claimId, historical.claimId]) {
    const claim = await scalar("select public.driver_finance_claim_json(c) as value from public.driver_finance_claims c where c.claim_id=$1", [id]);
    assert.equal(claim.status, "approved");
    assert.equal(claim.legacyUnverified, true);
    assert.match(claim.reviewNote, /未重新入账/);
    const event = await scalar("select actor_label as value from public.driver_finance_events where snapshot->>'claim_id'=$1 order by occurred_at desc limit 1", [id]);
    assert.equal(event, "系统/数据库操作");
  }
  const oldFuel = await scalar("select public.driver_daily_fuel_json(f) as value from public.driver_daily_fuel f where id=$1", [originalFuel.id]);
  assert.equal(oldFuel.status, "approved");
  assert.equal(oldFuel.legacyUnverified, true);
  assert.equal(await scalar("select actor_id as value from public.driver_daily_fuel_events where fuel_id=$1 order by (snapshot->>'version')::bigint desc limit 1", [originalFuel.id]), null);
  assert.equal(await scalar("select status as value from public.driver_finance_claims where claim_id=$1", [overtime.claimId]), overtime.status);
  assert.equal(await scalar("select status as value from public.driver_finance_claims where assignment_id=$1", [ids[9]]), "approved");
  assert.equal(await scalar("select status as value from public.driver_finance_claims where assignment_id=$1", [ids[8]]), "pending");
  assert.equal(await scalar("select status as value from public.driver_daily_fuel where service_date='2026-12-01'"), "pending");
  await db.exec(`create or replace function auth.uid() returns uuid language sql as $$select '${driver}'::uuid$$;`);
  await assert.rejects(scalar("select public.admin_edit_advance_item($1,$2,$3,2,$4,'Changed',200) as value",
    [order, date, original.claimId, expenseId]), /Historical claim must be reconciled manually/);
  await assert.rejects(scalar("select public.staff_delete_advance_item($1,$2,$3,2,$4) as value",
    [order, date, original.claimId, expenseId]), /Historical claim must be reconciled manually/);
  await assert.rejects(scalar("select public.staff_switch_advance_item($1,$2,$3,2,'trip',$4) as value",
    [order, date, original.claimId, expenseId]), /Historical claim must be reconciled manually/);
  await assert.rejects(fuel({ amount: 700, version: oldFuel.version }), /Historical claim must be reconciled manually/);
  assert.deepEqual(await day(), before);
  const exportData = await scalar("select public.staff_order_advance_export($1) as value", [order]);
  assert.equal(exportData.items.length, 2);
  assert.ok(exportData.items.every(item => item.legacyUnverified));

  const newClaim = await advance({ amount: 200 });
  const approved = await scalar("select public.review_driver_advance($1,'company',$2,'approved','',$3) as value",
    [assignment, newClaim.version, newClaim.claimId]);
  await scalar("select public.admin_edit_advance_item($1,$2,$3,$4,$5,'New',300) as value",
    [order, date, approved.claimId, approved.version, expenseId]);
  assert.equal((await day()).driverAdvanceCompanyReport, before.driverAdvanceCompanyReport + 300);
});

test("admin advance transactions verify previews and recompute totals including read-only history", async t => {
  const { db, scalar, day, advance } = await fixture(t, { reviewWorkflow: true });
  await db.exec(`alter table public.driver_finance_events add column id uuid default gen_random_uuid(),
    add column historical_link_id uuid, add column occurred_at timestamptz default now();
    alter table public.driver_auth_links add column user_id uuid, add column region_id uuid;
    update public.driver_auth_links set user_id='${driver}',region_id='${region}';
    alter table public.profiles add column full_name text, add column email text;
    update public.profiles set full_name='Test Admin',email='admin@example.invalid';`);
  await db.exec(read("20261224000000_advance_review_history"));
  const legacy = await advance({ amount: 50 });
  await db.exec(read("20261225000000_historical_advance_confirmation"));
  const pending = await advance({ amount: 200 });
  const approved = await scalar("select public.review_driver_advance($1,'company',$2,'approved','',$3) as value",
    [assignment, pending.version, pending.claimId]);
  await db.exec(read("20261228000000_admin_order_advance_transactions"));
  const state = () => scalar("select public.staff_order_advance_state($1,$2) as value", [order,date]);
  const mutate = (action, source, claim, item, version, category, detail, amount, receipts, preview) =>
    scalar("select public.admin_mutate_order_advance($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) as value",
      [order,date,action,source,claim,item,version,category,detail,amount,JSON.stringify(receipts),JSON.stringify(preview)]);
  const original = await state();
  assert.equal(original.booked.company, 300);
  assert.equal(original.totals.company, 250);
  await assert.rejects(mutate("add","manual",null,ids[10],null,"company","Paper",100,[], { ...original, booked: { ...original.booked, company: 1 } }), /Advance preview changed/);
  assert.equal(await scalar("select count(*)::int as value from public.admin_order_advance_items"), 0);
  await mutate("add","manual",null,ids[10],null,"company","Paper",100,[],original);
  assert.equal((await day()).driverAdvanceCompanyReport, 350);
  assert.equal(await scalar("select count(*)::int as value from public.admin_order_advance_events"), 1);
  await assert.rejects(mutate("edit","driver",legacy.claimId,expenseId,2,null,"Forbidden",900,[],await state()), /read-only/);
  await mutate("edit","driver",approved.claimId,expenseId,approved.version,null,"Corrected",400,[],await state());
  assert.equal((await day()).driverAdvanceCompanyReport, 550);
  await mutate("switch","manual",null,ids[10],1,"trip",null,null,[],await state());
  assert.equal((await day()).driverAdvanceCompanyReport, 450);
  assert.equal((await day()).driverAdvanceTripReport, 100);
  await mutate("delete","manual",null,ids[10],2,null,null,null,[],await state());
  assert.equal((await day()).driverAdvanceTripReport, 0);
  assert.equal(await scalar("select count(*)::int as value from public.admin_order_advance_events"), 3);
  await db.exec(read("20261230000000_admin_order_advance_history"));
  await db.exec(read("20270102000000_manual_advance_delete_history"));
  const history = await scalar("select public.admin_advance_history('2026-10',$1,1) as value", [region]);
  const removed = history.rows.find(row => row.after.note === "后台削除立替明细");
  assert.equal(removed.actor, "Test Admin");
  assert.equal(removed.before.items[0].amount, 100);
  assert.equal(removed.after.items.length, 0);
  assert.equal(removed.after.status, "deleted");
  assert.ok(history.rows.some(row => row.after.items.some(item => item.detail === "Corrected")));
  await db.exec(read("20270101000000_advance_manual_amount_source"));
  await db.exec(`grant select,update on public.orders to authenticated;
    set role authenticated;
    update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','800') where id='${order}';
    reset role;`);
  assert.equal((await state()).manual.company, true);
  assert.equal((await state()).manual.trip, false);
  await mutate("add","manual",null,ids[11],null,"company","Another",20,[],await state());
  assert.equal((await state()).manual.company, false);
  assert.equal((await day()).driverAdvanceCompanyReport, 470);
  await db.exec(read("20261231000000_advance_reconciliation_guard"));
  assert.equal(await scalar("select has_function_privilege('authenticated','public.staff_delete_advance_item(uuid,date,uuid,bigint,uuid)','execute') as value"), false);
  assert.equal(await scalar("select has_function_privilege('authenticated','public.staff_switch_advance_item(uuid,date,uuid,bigint,text,uuid)','execute') as value"), false);
  await assert.rejects(scalar("select public.admin_edit_advance_item($1,$2,$3,$4,$5,'Wrong',10) as value",
    [order,date,approved.claimId,approved.version + 1,expenseId]), /Claim changed/);
  const newPending = await advance({ amount: 10 });
  const pendingEdit = await scalar("select public.admin_edit_advance_item($1,$2,$3,$4,$5,'Pending',20) as value",
    [order,date,newPending.claimId,newPending.version,expenseId]);
  assert.equal(pendingEdit.claim.expenses[0].amount,20);
  assert.equal((await day()).driverAdvanceCompanyReport,470);
  await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select false$$");
  await assert.rejects(mutate("add","manual",null,ids[12],null,"company","Denied",10,[],await state()), /Admin required/);
});

test("advance review accepts active trip statuses and preserves booking safeguards", async t => {
  const { db, scalar, day, advance } = await fixture(t, { reviewWorkflow: true, reviewFix: false });
  let claim = await advance({ amount: 10 });
  const approve = current => scalar("select public.review_driver_advance($1,$2,$3,'approved','',$4) as value",
    [assignment, current.category, current.version, current.claimId]);
  await assert.rejects(approve(claim), /Trip changed/);
  assert.equal((await day()).driverAdvanceCompanyReport, 100);
  await db.exec(read("20270107000000_advance_review_active_assignments"));

  for (const [index, status] of ["assigned", "acknowledged", "en_route", "arrived", "in_service", "completed"].entries()) {
    await db.query("update public.driver_assignments set status=$1 where id=$2", [status, assignment]);
    if (index > 0) claim = await advance({ amount: 10 });
    assert.equal((await approve(claim)).status, "approved", status);
    assert.equal((await day()).driverAdvanceCompanyReport, 110 + index * 10);
  }

  await db.query("update public.driver_assignments set status='assigned' where id=$1", [assignment]);
  const tripClaim = await advance({ category: "trip", amount: 25 });
  assert.equal((await approve(tripClaim)).status, "approved");
  assert.equal((await day()).driverAdvanceTripReport, 225);

  claim = await advance({ amount: 10 });
  const before = await day();
  await db.query("update public.driver_assignments set status='revoked' where id=$1", [assignment]);
  await assert.rejects(approve(claim), /Trip changed/);
  await db.query("update public.driver_assignments set status='assigned' where id=$1", [assignment]);
  await db.query("update public.orders set status='キャンセル' where id=$1", [order]);
  await assert.rejects(approve(claim), /Trip changed/);
  await db.query("update public.orders set status='予約',driver='Other Driver' where id=$1", [order]);
  await assert.rejects(approve(claim), /Category finance\/driver changed/);
  await db.query("update public.orders set driver='Test Driver',finance_by_date=jsonb_set(finance_by_date,$2,'999') where id=$1",
    [order, [date, "driverAdvanceCompanyReport"]]);
  await assert.rejects(approve(claim), /Category finance\/driver changed/);
  await db.query("update public.orders set finance_by_date=jsonb_set(finance_by_date,$2,to_jsonb($3::numeric)) where id=$1",
    [order, [date, "driverAdvanceCompanyReport"], before.driverAdvanceCompanyReport]);
  await assert.rejects(approve({ ...claim, version: claim.version - 1 }), /Pending category changed/);
  assert.deepEqual(await day(), before);
  assert.equal(await scalar("select status as value from public.driver_finance_claims where claim_id=$1", [claim.claimId]), "pending");
});

test("administrator reviews an eligible unassigned driver's advances without using the administrator's driver identity", async t => {
  const { db, scalar, day, advance } = await fixture(t, { reviewWorkflow: true });
  await db.exec(`
    delete from public.driver_assignments where id='${assignment}';
    alter table public.orders add column time text not null default '09:00';
    create function public.service_driver_name(o public.orders, day date) returns text
      language sql as $$select coalesce(o.finance_by_date->day::text->>'driver',o.driver)$$;
    create or replace function public.driver_identity() returns table(driver_id uuid,region_id uuid,driver_name text)
      language sql as $$select '${driver}'::uuid,'${region}'::uuid,'Test Driver'::text
        where current_setting('test.actor',true)='driver'$$;
    create or replace function public.driver_historical_orders(day date) returns table(order_id uuid,service_date date)
      language sql as $$select '${order}'::uuid,day from public.driver_identity()$$;
    select set_config('test.actor','driver',false);
  `);
  const company = await advance({ history: true, amount: 1500 });
  const trip = await advance({ history: true, category: "trip", amount: 700 });
  const review = claim => scalar("select public.review_driver_advance($1,$2,$3,'approved','',$4) as value",
    [link, claim.category, claim.version, claim.claimId]);
  await db.exec("select set_config('test.actor','admin',false)");
  await assert.rejects(review(company), /Historical order changed/);
  assert.equal((await day()).driverAdvanceCompanyReport, 100);
  await db.exec(read("20270109000000_historical_advance_review_identity"));

  await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select false$$");
  await assert.rejects(review(company), /Admin required/);
  await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select true$$");
  await assert.rejects(review({ ...company, version: company.version + 1 }), /Pending category changed/);
  await db.query("update public.orders set status='キャンセル' where id=$1", [order]);
  await assert.rejects(review(company), /Historical order changed/);
  await db.query("update public.orders set status='予約',driver='Other Driver' where id=$1", [order]);
  await assert.rejects(review(company), /Historical order changed/);
  await db.query("update public.orders set driver='Test Driver',off_dates=array[$2::date] where id=$1", [order, date]);
  await assert.rejects(review(company), /Historical order changed/);
  await db.query("update public.orders set off_dates='{}' where id=$1", [order]);
  await db.query("insert into public.drivers values($1,$2,'Test Driver')", [ids[8], region]);
  await assert.rejects(review(company), /Historical order changed/);
  await db.query("delete from public.drivers where id=$1", [ids[8]]);
  await db.query("insert into public.driver_assignments values($1,$2,$3,$4,'assigned',$5)",
    [assignment, order, driver, region, date]);
  await assert.rejects(review(company), /Historical order changed/);
  await db.query("delete from public.driver_assignments where id=$1", [assignment]);
  await db.query("update public.driver_finance_claims set region_id=$2 where claim_id=$1", [company.claimId, ids[9]]);
  await assert.rejects(review(company), /Historical order changed/);
  await db.query("update public.driver_finance_claims set region_id=$2 where claim_id=$1", [company.claimId, region]);
  await db.query("update public.orders set finance_by_date=jsonb_set(finance_by_date,$2,'999') where id=$1",
    [order, [date, "driverAdvanceCompanyReport"]]);
  await assert.rejects(review(company), /Category finance\/driver changed/);
  await db.query("update public.orders set finance_by_date=jsonb_set(finance_by_date,$2,'100') where id=$1",
    [order, [date, "driverAdvanceCompanyReport"]]);
  assert.equal((await review(company)).status, "approved");
  assert.equal((await day()).driverAdvanceCompanyReport, 1600);
  assert.equal((await review(trip)).status, "approved");
  assert.equal((await day()).driverAdvanceTripReport, 900);
  await assert.rejects(review(company), /Pending category changed/);
  assert.equal((await day()).driverAdvanceCompanyReport, 1600);
});

test("unassigned December orders remain visible and reviewable without becoming historical by service date", async t => {
  const { db, scalar, advance } = await fixture(t, { reviewWorkflow: true, serviceDate: "2026-12-03" });
  await db.exec(`
    delete from public.driver_assignments where id='${assignment}';
    alter table public.orders add column time text not null default '09:00', add column notes text not null default '';
    alter table public.driver_historical_finance_links add column created_by uuid;
    alter table public.driver_historical_finance_links add unique(order_id,service_date,driver_id);
    alter table public.driver_historical_finance_links alter column id set default gen_random_uuid();
    alter table public.driver_finance_claims add column legacy_unverified boolean not null default false;
    create function public.service_driver_name(o public.orders, day date) returns text
      language sql as $$select coalesce(o.finance_by_date->day::text->>'driver',o.driver)$$;
    create function public.service_vehicle_name(o public.orders, day date) returns text language sql as $$select o.vehicle$$;
    create function public.service_vehicle_plate(o public.orders, day date) returns text language sql as $$select o.vehicle_plate$$;
    drop function public.driver_historical_orders(date);
  `);
  await db.exec(definition(read("20261114000000_driver_historical_orders"), "driver_historical_orders"));
  await db.exec(definition(historical, "ensure_driver_historical_finance_links"));
  await db.exec(read("20270109000000_historical_advance_review_identity"));
  await db.exec(read("20270110000000_driver_unassigned_order_visibility"));
  const list = day => scalar("select coalesce(jsonb_agg(to_jsonb(h)),'[]') as value from public.driver_historical_orders_v2($1) h", [day]);
  assert.equal((await list("2026-12-03"))[0].order_start_date, "2026-12-03");
  await db.query("update public.orders set date='2026-11-30' where id=$1", [order]);
  const old = await list("2026-12-03");
  assert.equal(old[0].order_start_date, "2026-11-30");
  await db.query("update public.orders set date='2026-12-01',end_date='2026-12-20' where id=$1", [order]);
  assert.equal((await list("2026-12-20"))[0].order_start_date, "2026-12-01");
  await db.query("insert into public.driver_assignments values($1,$2,$3,$4,'revoked','2026-12-03')",
    [assignment, order, driver, region]);
  assert.equal((await list("2026-12-03")).length, 1);
  const claim = await advance({ history: true });
  assert.equal(claim.displayHistorical, false);
  assert.equal((await scalar("select public.review_driver_advance($1,'company',$2,'approved','',$3) as value",
    [link, claim.version, claim.claimId])).status, "approved");
  await db.query("update public.driver_assignments set status='assigned' where id=$1", [assignment]);
  assert.equal((await list("2026-12-03")).length, 0);
  const future = await scalar("select ((now() at time zone 'Asia/Tokyo')::date+1)::text as value");
  await db.query("update public.orders set end_date=$2 where id=$1", [order, future]);
  assert.equal((await list(future))[0].order_start_date, "2026-12-01");
  await scalar("select public.ensure_driver_historical_finance_links($1) as value", [future.slice(0,7)]);
  const futureLink = await scalar(`select id as value from public.driver_historical_finance_links
    where order_id=$1 and service_date=$2 and driver_id=$3`, [order, future, driver]);
  const items = JSON.stringify([{ id: expenseId, type: "company", detail: "Future", amount: 25, receipts: [] }]);
  await assert.rejects(scalar("select public.submit_driver_historical_finance($1,'overtime',0,$2,'[]',1) as value",
    [futureLink, ids[11]]), /Future overtime unavailable/);
  const pending = await scalar("select public.submit_driver_historical_finance($1,'company',0,$2,$3,0) as value",
    [futureLink, ids[12], items]);
  assert.equal(pending.status, "pending");
  assert.equal((await scalar("select public.review_driver_advance($1,'company',$2,'approved','',$3) as value",
    [futureLink, pending.version, pending.claimId])).status, "approved");
});

test("advance submissions await review and allow a new submission after approval", async t => {
  const { scalar, day, advance, request } = await fixture(t, { reviewWorkflow: true });
  for (const history of [false, true]) {
    const before = (await day()).driverAdvanceCompanyReport;
    const key = request();
    const first = await advance({ history, key });
    assert.equal(first.status, "pending");
    assert.equal((await day()).driverAdvanceCompanyReport, before);
    const revised = await advance({ history, version: first.version, amount: 1200 });
    assert.equal(revised.status, "pending");
    assert.equal((await day()).driverAdvanceCompanyReport, before);
    const subject = history ? link : assignment;
    const approved = await scalar("select public.review_driver_advance($1,'company',$2,'approved','',$3) as value",
      [subject, revised.version, revised.claimId]);
    assert.equal(approved.status, "approved");
    assert.equal((await day()).driverAdvanceCompanyReport, before + 1200);
    const second = await advance({ history, amount: 500 });
    assert.equal(second.status, "pending");
    assert.notEqual(second.claimId, first.claimId);
    assert.equal((await day()).driverAdvanceCompanyReport, before + 1200);
    await assert.rejects(scalar("select public.review_driver_advance($1,'company',$2,'approved','',$3) as value",
      [subject, second.version, first.claimId]), /Pending category changed/);
    await assert.rejects(scalar("select public.review_driver_finance($1,'company',$2,'approved','') as value",
      [subject, second.version]), /Claim-specific advance review required/);
    assert.equal((await scalar("select count(*)::int as value from public.driver_finance_claims where claim_id=$1 and status='approved'",
      [first.claimId])), 1);
  }
});

test("admin edits pending and approved amounts atomically without overwriting unrelated finances", async t => {
  const { db, scalar, day, advance } = await fixture(t, { reviewWorkflow: true });
  let c = await advance();
  const edit = (claim, version, detail, amount) => scalar(
    "select public.admin_edit_advance_item($1,$2,$3,$4,$5,$6,$7) as value",
    [order, date, claim, version, expenseId, detail, amount]);
  const before = await day();
  await edit(c.claimId, c.version, "Corrected", 2000);
  assert.deepEqual(await day(), before);
  await assert.rejects(edit(c.claimId, c.version, "Stale", 500), /Claim changed/);
  c = await scalar("select public.review_driver_advance($1,'company',$2,'approved','',$3) as value",
    [assignment, c.version + 1, c.claimId]);
  assert.equal((await day()).driverAdvanceCompanyReport, 2100);
  await edit(c.claimId, c.version, "Final", 1200);
  assert.equal((await day()).driverAdvanceCompanyReport, 1300);
  assert.equal((await day()).fuelCost, before.fuelCost);
  assert.ok(await scalar("select exists(select 1 from public.driver_finance_events where snapshot->'expenses' @> '[{\"detail\":\"Corrected\"}]') as value"));
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','100') where id='${order}'`);
  const mismatch = await day();
  await assert.rejects(edit(c.claimId, c.version + 1, "Blocked", 1500), /Booked advance changed/);
  assert.deepEqual(await day(), mismatch);
  await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select false$$");
  await assert.rejects(edit(c.claimId, c.version + 1, "Blocked", 1500), /Admin required/);
});

test("order advance export includes only confirmed details across claims and flags pending submissions", async t => {
  const { db, scalar, advance } = await fixture(t, { reviewWorkflow: true });
  const company = await advance();
  await scalar("select public.review_driver_advance($1,'company',$2,'approved','',$3) as value",
    [assignment, company.version, company.claimId]);
  await advance({ category: "trip", amount: 800 });
  const exported = await scalar("select public.staff_order_advance_export($1) as value", [order]);
  assert.equal(exported.pendingCount, 1);
  assert.equal(exported.items.length, 1);
  assert.equal(exported.items[0].category, "company");
  assert.equal(exported.items[0].amount, 1500);
  assert.equal(exported.items[0].date, date);
  assert.equal(exported.items[0].driver, "Test Driver");
  assert.equal(exported.items[0].vehicle, "Car");
  assert.equal(Object.hasOwn(exported.items[0], "receipts"), false);
  await db.query(`update public.orders set end_date='2026-10-02',
    finance_by_date=jsonb_set(finance_by_date,'{2026-10-02}', '{"vehicle":"Other bus","vehiclePlate":""}') where id=$1`, [order]);
  await db.query("insert into public.driver_assignments values($1,$2,$3,$4,'assigned','2026-10-02')",
    [ids[14], order, driver, region]);
  await db.query(`insert into public.driver_finance_claims(assignment_id,driver_id,region_id,category,status,expenses,overtime_hours,baseline,request_id)
    values($1,$2,$3,'trip','approved',$4,0,'{}',$5)`,
    [ids[14], driver, region, JSON.stringify([{ id: ids[13], type: "trip", detail: "Second day", amount: 300, receipts: [] }]), ids[16]]);
  const acrossDates = await scalar("select public.staff_order_advance_export($1) as value", [order]);
  assert.equal(acrossDates.items.length, 2);
  assert.equal(acrossDates.items[1].date, "2026-10-02");
  assert.equal(acrossDates.items[1].vehicle, "Other bus");
  assert.equal(acrossDates.items[1].vehiclePlate, "");
  assert.equal(acrossDates.pendingCount, 1);
  await db.exec(`create or replace function public.is_admin() returns boolean language sql as $$select false$$;
    update public.profiles set region_id='${ids[15]}'`);
  await assert.rejects(scalar("select public.staff_order_advance_export($1) as value", [order]), /access required/);
});

test("admin moves a pending item between categories without booking or losing its history", async t => {
  const { db, scalar, day, advance } = await fixture(t, { reviewWorkflow: true });
  const receipt = `${driver}/${assignment}/company/${ids[17]}.jpg`;
  await db.query("insert into storage.objects values('driver-finance-receipts',$1)", [receipt]);
  const c = await advance({ receipts: [receipt] });
  const before = await day();
  const move = (claimId, version, category) => scalar(
    "select public.admin_switch_pending_advance_item($1,$2,$3,$4,$5,$6) as value",
    [order, date, claimId, version, expenseId, category]);
  await move(c.claimId, c.version, "trip");
  assert.deepEqual(await day(), before);
  const target = await scalar("select public.driver_finance_claim_json(c) as value from public.driver_finance_claims c where category='trip'");
  assert.equal(target.status, "pending");
  assert.equal(target.expenses[0].type, "trip");
  assert.deepEqual(target.expenses[0].receipts, [receipt]);
  await assert.rejects(move(c.claimId, c.version, "trip"), /Claim changed/);
  await move(target.claimId, target.version, "company");
  assert.deepEqual(await day(), before);
  const reopened = await scalar("select public.driver_finance_claim_json(c) as value from public.driver_finance_claims c where claim_id=$1", [c.claimId]);
  assert.equal(reopened.status, "pending");
  assert.equal(reopened.expenses[0].type, "company");
  assert.ok(await scalar("select exists(select 1 from public.driver_finance_events where snapshot->'expenses' @> '[{\"detail\":\"Test\"}]') as value"));
  await db.exec("create or replace function public.is_admin() returns boolean language sql as $$select false$$");
  await assert.rejects(move(reopened.claimId, reopened.version, "trip"), /Admin required/);
  assert.deepEqual(await day(), before);
});

test("confirmed transfers and deletions check all claims and leave pending destinations untouched", async t => {
  const { db, scalar, day, request } = await fixture(t, { reviewWorkflow: true });
  const make = async (category, status, amount, itemId) => scalar(
    `insert into public.driver_finance_claims(assignment_id,driver_id,region_id,category,status,expenses,overtime_hours,baseline,request_id)
     values($1,$2,$3,$4,$5,$6,0,'{}',$7) returning claim_id as value`,
    [assignment, driver, region, category, status, JSON.stringify([{ id: itemId, type: category,
      detail: "Item", amount, receipts: [`${driver}/${assignment}/company/${ids[17]}.jpg`] }]), request()]);
  const source = await make("company", "approved", 600, ids[8]);
  await make("company", "approved", 700, ids[9]);
  await make("trip", "approved", 200, ids[10]);
  await make("trip", "approved", 300, ids[11]);
  const pending = await make("trip", "pending", 100, ids[12]);
  const setBooked = (company, trip) => db.query(
    "update public.orders set finance_by_date=jsonb_set(finance_by_date,ARRAY[$2],(finance_by_date->$2)||jsonb_build_object('driverAdvanceCompanyReport',$3::int,'driverAdvanceTripReport',$4::int)) where id=$1",
    [order, date, company, trip]);
  const move = () => scalar("select public.staff_switch_advance_item($1,$2,$3,1,'trip',$4) as value",
    [order, date, source, ids[8]]);
  const remove = () => scalar("select public.staff_delete_advance_item($1,$2,$3,1,$4) as value",
    [order, date, source, ids[8]]);
  await setBooked(1000, 500);
  const before = await day();
  await assert.rejects(move(), /Booked advance changed/);
  await assert.rejects(remove(), /Booked advance changed/);
  assert.deepEqual(await day(), before);
  await setBooked(1300, 400);
  await assert.rejects(move(), /Target booked advance changed/);
  await setBooked(1300, 500);
  await move();
  assert.equal((await day()).driverAdvanceCompanyReport, 700);
  assert.equal((await day()).driverAdvanceTripReport, 1100);
  const untouched = await scalar("select public.driver_finance_claim_json(c) as value from public.driver_finance_claims c where claim_id=$1", [pending]);
  assert.equal(untouched.status, "pending");
  assert.equal(untouched.version, 1);
  const moved = await scalar(`select e as value from public.driver_finance_claims c,
    jsonb_array_elements(c.expenses) e where c.status='approved' and c.category='trip' and e->>'id'=$1`, [ids[8]]);
  assert.equal(moved.type, "trip");
  assert.equal(moved.receipts.length, 1);
});

test("future orders allow advance prefill without posting until the service date and reject future overtime or fuel", async t => {
  const { db, scalar, advance, request } = await fixture(t);
  const futureDate = await scalar("select (current_date+30)::text as value");
  const serviceDate = await scalar("select current_date::text as value");
  const finance = await scalar("select finance_by_date->$2 as value from public.orders where id=$1", [order, date]);
  await db.query("update public.orders set date=$2::date,end_date=$2::date,finance_by_date=jsonb_build_object(($2::date)::text,$3::jsonb) where id=$1",
    [order, futureDate, JSON.stringify(finance)]);
  await db.query("update public.driver_assignments set service_date=$2 where id=$1", [assignment, futureDate]);

  const projection = await scalar("select pg_get_functiondef('public.driver_finance_data(text)'::regprocedure) as value");
  assert.doesNotMatch(projection, /a\.service_date\s*<=\s*\(now\(\) at time zone/);
  const futureReceipt = `${driver}/${assignment}/company/${ids[17]}.jpg`;
  await db.query("insert into storage.objects values('driver-finance-receipts',$1)", [futureReceipt]);
  assert.equal(await scalar("select public.can_access_driver_receipt($1,true) as value", [futureReceipt]), true);
  const company = await advance({ category: "company", amount: 1500 });
  const trip = await advance({ category: "trip", amount: 2500 });
  assert.equal(company.status, "pending");
  assert.equal(trip.status, "pending");
  const futureFinance = await scalar("select finance_by_date->$2 as value from public.orders where id=$1", [order, futureDate]);
  assert.equal(futureFinance.driverAdvanceCompanyReport, 100);
  assert.equal(futureFinance.driverAdvanceTripReport, 200);
  await assert.rejects(advance({ category: "overtime", hours: 1 }), /Completed own trip required/);
  await assert.rejects(scalar("select public.submit_driver_daily_fuel($1,$2,0,$3,1000,'[]'::jsonb) as value",
    [futureDate, assignment, request()]), /Completed own day required/);

  await db.query("update public.orders set date=$2::date,end_date=$2::date,finance_by_date=jsonb_build_object(($2::date)::text,$3::jsonb) where id=$1",
    [order, serviceDate, JSON.stringify(futureFinance)]);
  await db.query("update public.driver_assignments set service_date=$2,status='completed' where id=$1",
    [assignment, serviceDate]);
  const postedCompany = await advance({ category: "company", amount: 1500, version: company.version });
  const postedTrip = await advance({ category: "trip", amount: 2500, version: trip.version });
  assert.equal(postedCompany.status, "approved");
  assert.equal(postedTrip.status, "approved");
  const postedFinance = await scalar("select finance_by_date->$2 as value from public.orders where id=$1", [order, serviceDate]);
  assert.equal(postedFinance.driverAdvanceCompanyReport, 1600);
  assert.equal(postedFinance.driverAdvanceTripReport, 2700);
});

test("staff deletes one expense, reverses only its amount and preserves photos in audit, other details and driver editability", async t => {
  const { db, scalar, day, advance } = await fixture(t);
  const photo = `${driver}/${assignment}/company/${ids[16]}.jpg`;
  await db.query("insert into storage.objects values('driver-finance-receipts',$1)", [photo]);
  const c = await advance({ receipts: [photo] });
  const item = { id: ids[9], type: "company", detail: "Keep", amount: 300, receipts: [] };
  await db.query("update public.driver_finance_claims set expenses=expenses||$2::jsonb where claim_id=$1",
    [c.claim_id, JSON.stringify([item])]);
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','1900') where id='${order}'`);
  const run = (version = c.version, expense = expenseId) => scalar(
    "select public.staff_delete_advance_item($1,$2,$3,$4,$5) as value", [order, date, c.claim_id, version, expense]);
  await assert.rejects(run(c.version, ids[19]), /Expense changed/);
  await db.exec(`update public.profiles set region_id='${ids[15]}'`);
  await assert.rejects(run(), /access required/);
  await db.exec(`update public.profiles set region_id='${region}'`);
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','100') where id='${order}'`);
  await assert.rejects(run(), error => error.code === "PT409" && /Booked advance changed/.test(error.message));
  assert.equal(await scalar("select version as value from public.driver_finance_claims where claim_id=$1", [c.claim_id]), c.version);
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','1900') where id='${order}'`);
  const before = await day();
  await run();
  assert.equal((await day()).driverAdvanceCompanyReport, 400);
  assert.equal((await day()).driverAdvanceTripReport, before.driverAdvanceTripReport);
  assert.equal((await day()).fuelCost, before.fuelCost);
  const updated = await scalar("select to_jsonb(c) as value from public.driver_finance_claims c where claim_id=$1", [c.claim_id]);
  assert.deepEqual(updated.expenses, [item]);
  await assert.rejects(run(), /Claim changed/);
  assert.ok((await scalar("select count(*)::int as value from public.driver_finance_events where snapshot->'expenses' @> '[{\"detail\":\"Test\"}]'")) > 0);
  assert.equal(await scalar("select count(*)::int as value from storage.objects where name=$1", [photo]), 1);
  await scalar("select public.staff_delete_advance_item($1,$2,$3,$4,$5) as value",
    [order, date, c.claim_id, updated.version, ids[9]]);
  assert.equal((await day()).driverAdvanceCompanyReport, 100);
  const empty = await scalar("select to_jsonb(c) as value from public.driver_finance_claims c where claim_id=$1", [c.claim_id]);
  await advance({ version: empty.version, amount: 500 });
  assert.equal((await day()).driverAdvanceCompanyReport, 600);
});

test("single expense switch transfers only its amount and all photos and keeps other source details in order", async t => {
  const { db, scalar, day, request } = await fixture(t);
  const photos = [ids[12], ids[13]].map(id => `${driver}/${assignment}/company/${id}.jpg`);
  for (const path of photos) await db.query("insert into storage.objects values('driver-finance-receipts',$1)", [path]);
  const expenses = [
    { id: ids[8], type: "company", detail: "Parking", amount: 1000, receipts: [] },
    { id: ids[9], type: "company", detail: "Toll", amount: 2000, receipts: photos },
    { id: ids[10], type: "company", detail: "Other", amount: 3000, receipts: [] },
  ];
  const c = await scalar("select public.submit_driver_finance($1,'company',0,$2,$3,0) as value",
    [assignment, request(), JSON.stringify(expenses)]);
  const run = (expense = ids[9], version = c.version) => scalar(
    "select public.staff_switch_advance_item($1,$2,$3,$4,'trip',$5) as value",
    [order, date, c.claim_id, version, expense]);
  await assert.rejects(run(ids[19]), /Expense changed/);
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','1000') where id='${order}'`);
  const inconsistent = await day();
  await assert.rejects(run(), error => error.code === "PT409" && /Booked advance changed/.test(error.message));
  assert.deepEqual(await day(), inconsistent);
  assert.equal(await scalar("select version as value from public.driver_finance_claims where claim_id=$1", [c.claim_id]), c.version);
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','6100') where id='${order}'`);
  assert.equal((await day()).driverAdvanceCompanyReport, 6100);
  await run();
  const source = await scalar("select to_jsonb(c) as value from public.driver_finance_claims c where claim_id=$1", [c.claim_id]);
  const dest = await scalar("select to_jsonb(c) as value from public.driver_finance_claims c where assignment_id=$1 and category='trip'", [assignment]);
  assert.deepEqual(source.expenses, [expenses[0], expenses[2]]);
  assert.deepEqual(dest.expenses, [{ ...expenses[1], type: "trip" }]);
  assert.equal((await day()).driverAdvanceCompanyReport, 4100);
  assert.equal((await day()).driverAdvanceTripReport, 2200);
  await assert.rejects(run(), /Claim changed/);
  const listing = await scalar("select public.staff_order_advances($1,$2) as value", [order, date]);
  assert.equal(listing.find(item => item.claimId === c.claim_id).expenses.length, 2);
  await scalar("select public.staff_switch_advance_item($1,$2,$3,$4,'company',$5) as value",
    [order, date, dest.claim_id, dest.version, ids[9]]);
  assert.equal((await day()).driverAdvanceCompanyReport, 6100);
  assert.equal((await day()).driverAdvanceTripReport, 200);
});

test("staff advance switch moves receipts and money both directions, merges historical claims, audits and rejects stale versions", async t => {
  const { db, scalar, day, advance, request } = await fixture(t);
  const receipts = [`${driver}/${assignment}/company/${ids[11]}.jpg`];
  await db.query("insert into storage.objects values('driver-finance-receipts',$1)", [receipts[0]]);
  const source = await advance({ receipts });
  const switchClaim = (c, category) => scalar(
    "select public.staff_switch_advance_category($1,$2,$3,$4,$5) as value",
    [order, date, c.claim_id, c.version, category]);
  const before = await day();
  await switchClaim(source, "trip");
  let f = await day();
  assert.equal(f.driverAdvanceCompanyReport, 100);
  assert.equal(f.driverAdvanceTripReport, 1700);
  assert.equal(f.fuelCost, before.fuelCost);
  assert.equal(f.fixedWage, before.fixedWage);
  const target = await scalar("select to_jsonb(c) as value from public.driver_finance_claims c where assignment_id=$1 and category='trip'", [assignment]);
  assert.deepEqual(target.expenses[0].receipts, receipts);
  assert.equal(target.expenses[0].type, "trip");
  await assert.rejects(switchClaim(source, "trip"), /Claim changed/);
  const targetEdited = await advance({ category: "trip", version: target.version, receipts });
  await switchClaim(targetEdited, "company");
  f = await day(); assert.equal(f.driverAdvanceCompanyReport, 1600); assert.equal(f.driverAdvanceTripReport, 200);
  const current = await scalar("select to_jsonb(c) as value from public.driver_finance_claims c where claim_id=$1", [source.claim_id]);
  assert.equal(current.expenses[0].amount, 1500);
  assert.ok(current.version > source.version);
  await assert.rejects(advance({ version: source.version, key: request() }), /version|changed/i);
  const edited = await advance({ version: current.version, amount: 1200 });
  assert.equal((await day()).driverAdvanceCompanyReport, 1300);
  const historicalSource = await advance({ history: true, amount: 300 });
  await db.exec(`update public.driver_finance_claims set expenses=jsonb_set(expenses,'{0,id}','"${ids[9]}"')
    where claim_id='${historicalSource.claim_id}'`);
  const historicalTarget = await advance({ history: true, category: "trip", amount: 400 });
  await switchClaim(historicalSource, "trip");
  const merged = await scalar("select to_jsonb(c) as value from public.driver_finance_claims c where claim_id=$1", [historicalTarget.claim_id]);
  assert.equal(merged.expenses.length, 2);
  assert.equal(merged.expenses.reduce((sum, item) => sum + item.amount, 0), 700);
  const listed = await scalar("select public.staff_order_advances($1,$2) as value", [order, date]);
  assert.equal(listed.length, 2);
  assert.ok(listed.some(item => item.claimId === edited.claim_id && item.amount === 1200));
  assert.ok((await scalar("select count(*)::int as value from public.driver_finance_events")) >= 10);
});

test("staff category switch rolls back on wrong region, wrong order, target pending, underflow and overflow", async t => {
  const { db, scalar, day, advance } = await fixture(t);
  const c = await advance();
  const run = (target = order) => scalar("select public.staff_switch_advance_category($1,$2,$3,$4,'trip') as value",
    [target, date, c.claim_id, c.version]);
  await assert.rejects(run(otherOrder), /subject changed/);
  const unclaimed = `${driver}/${assignment}/company/${ids[12]}.jpg`;
  await db.query("insert into storage.objects values('driver-finance-receipts',$1)", [unclaimed]);
  await assert.rejects(advance({ category: "trip", receipts: [unclaimed] }), /Receipt not available/);
  await db.exec(`update public.profiles set region_id='${ids[10]}'`);
  await assert.rejects(run(), /access required/);
  await db.exec(`update public.profiles set region_id='${region}'`);
  await db.exec(`insert into public.driver_finance_claims(assignment_id,driver_id,region_id,category,status,expenses)
    values('${assignment}','${driver}','${region}','trip','pending','[]')`);
  const before = await day();
  await assert.rejects(run(), /review first/);
  assert.deepEqual(await day(), before);
  await db.exec(`update public.driver_finance_claims set status='approved' where category='trip';
    update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','10') where id='${order}'`);
  await assert.rejects(run(), /Booked advance changed/);
  await db.exec(`update public.orders set finance_by_date=jsonb_set(
    jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','1600'),
    '{${date},driverAdvanceTripReport}','99999999999999') where id='${order}'`);
  await assert.rejects(run(), /Finance limit exceeded/);
  assert.equal(await scalar("select version as value from public.driver_finance_claims where claim_id=$1", [c.claim_id]), c.version);
  await db.exec("create or replace function public.is_staff() returns boolean language sql as $$select false$$");
  await assert.rejects(run(), /Staff required/);
});

test("approved live and historical advances edit up/down, clear, retry once and preserve staff additions and audit history", async t => {
  const { db, scalar, day, advance, request } = await fixture(t);
  for (const history of [false, true]) {
    let c = await advance({ history });
    const initial = (await day()).driverAdvanceCompanyReport;
    const key = request();
    c = await advance({ history, amount: 2000, version: c.version, key });
    assert.equal(c.status, "approved");
    assert.equal((await day()).driverAdvanceCompanyReport, initial + 500);
    const events = await scalar("select count(*)::int as value from public.driver_finance_events");
    await advance({ history, amount: 2000, version: c.version - 2, key });
    assert.equal(await scalar("select count(*)::int as value from public.driver_finance_events"), events);
    await assert.rejects(advance({ history, amount: 2000, version: c.version - 2 }), /already submitted|changed/);
    await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}',
      to_jsonb((finance_by_date->'${date}'->>'driverAdvanceCompanyReport')::numeric+300)) where id='${order}';`);
    c = await advance({ history, amount: 100, version: c.version });
    assert.equal((await day()).driverAdvanceCompanyReport, initial - 1100);
    c = await advance({ history, amount: 0, version: c.version });
    assert.equal((await day()).driverAdvanceCompanyReport, initial - 1200);
    assert.equal(c.review_note, "修改后按差额更新入账");
    assert.equal((await day()).fixedWage, 5000);
    assert.ok(await scalar("select exists(select 1 from public.driver_finance_events where snapshot->>'status'='approved') as value"));
  }
  let trip = await advance({ category: "trip", amount: 300 });
  await advance({ category: "trip", amount: 800, version: trip.version });
  assert.equal((await day()).driverAdvanceTripReport, 1000);
  assert.equal((await day()).fuelCost, 2000);
  assert.equal(await scalar(`select finance_by_date->'2026-10-02'->>'fuelCost' as value from public.orders where id='${order}'`), "99");
});

test("fuel corrections and reassignment remove the previous contribution exactly once and retain unrelated order costs", async t => {
  const { scalar, day, fuel, request } = await fixture(t);
  let c = await fuel();
  assert.equal((await day()).fuelCost, 8000);
  c = await fuel({ amount: 4000, version: c.version });
  assert.equal((await day()).fuelCost, 6000);
  const key = request();
  const version = c.version;
  c = await fuel({ target: otherAssignment, amount: 7000, version, key });
  assert.equal((await day()).fuelCost, 2000);
  assert.equal((await day(otherOrder)).fuelCost, 7500);
  const events = await scalar("select count(*)::int as value from public.driver_daily_fuel_events");
  await fuel({ target: otherAssignment, amount: 7000, version, key });
  assert.equal(await scalar("select count(*)::int as value from public.driver_daily_fuel_events"), events);
  c = await fuel({ target: otherAssignment, amount: 0, version: c.version });
  assert.equal((await day(otherOrder)).fuelCost, 500);
  assert.equal((await day()).driverAdvanceCompanyReport, 100);
  assert.equal(c.amount, 0);
});

test("fuel submissions require receipts and preserve manually changed costs atomically", async t => {
  const { db, scalar, day, fuel, request } = await fixture(t);
  await db.exec(read("20261226000000_fuel_receipt_conflict"));
  await db.exec(read("20261227000000_fuel_retry_account_conflict"));
  await db.exec(read("20270103000000_fuel_manual_amount_source"));
  const path = `${driver}/${date}/${expenseId}.jpg`;
  await db.query("insert into storage.objects values('driver-fuel-receipts',$1)", [path]);
  await assert.rejects(fuel({ receipts: [] }), /Fuel receipt required/);
  await assert.rejects(fuel({ receipts: [path] }), /Fuel account changed/);
  assert.equal((await day()).fuelCost, 2000);
  assert.equal(await scalar("select count(*)::int as value from public.driver_daily_fuel"), 0);

  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},fuelCost}','0') where id='${order}'`);
  const key = request();
  let claim = await fuel({ receipts: [path], key, amount: 5000 });
  const events = await scalar("select count(*)::int as value from public.driver_daily_fuel_events");
  await fuel({ receipts: [path], key, amount: 5000 });
  assert.equal(await scalar("select count(*)::int as value from public.driver_daily_fuel_events"), events);
  const revisionKey = request();
  const previousVersion = claim.version;
  claim = await fuel({ receipts: [path], amount: 5100, version: previousVersion, key: revisionKey });
  assert.equal((await day()).fuelCost, 5100);
  await db.exec(`grant select,update on public.orders to authenticated;
    create or replace function public.is_admin() returns boolean language sql as $$select true$$;
    set role authenticated;
    update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},fuelCost}','6000') where id='${order}';
    reset role;`);
  await assert.rejects(fuel({ receipts: [path], key: revisionKey, amount: 5100, version: previousVersion }), /Fuel account changed/);
  await assert.rejects(fuel({ receipts: [path], amount: 5200, version: claim.version }), /Fuel account changed/);
  assert.equal((await day()).fuelCost, 6000);
  assert.equal(await scalar("select amount as value from public.driver_daily_fuel"), 5100);
  assert.equal(await scalar("select version as value from public.driver_daily_fuel"), claim.version);
  await db.exec(`set role authenticated;
    update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},fuelCost}','5100') where id='${order}';
    reset role;`);
  await assert.rejects(fuel({ receipts: [path], amount: 5200, version: claim.version }), /Fuel account changed/);
  assert.equal((await day()).fuelCost, 5100);
});

test("multiple fuel items post once, revise by delta, and lock at the first submission's Japan-day boundary", async t => {
  const date = "2026-12-01";
  const { db, scalar, day, request } = await fixture(t, { reviewWorkflow: true, serviceDate: date });
  await db.exec(read("20261225000000_historical_advance_confirmation"));
  await db.exec(read("20261226000000_fuel_receipt_conflict"));
  await db.exec(read("20261227000000_fuel_retry_account_conflict"));
  await db.exec(read("20270103000000_fuel_manual_amount_source"));
  await db.exec("alter table public.driver_daily_fuel_events add column occurred_at timestamptz not null default now()");
  await db.exec(read("20270106000000_driver_fuel_multiple_items"));
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},fuelCost}','0') where id='${order}'`);
  const paths = [expenseId, ids[9]].map(id => `${driver}/${date}/${id}.jpg`);
  for (const path of paths) await db.query("insert into storage.objects values('driver-fuel-receipts',$1)", [path]);
  const submit = (fuelId, version, key, amount, path, target = assignment) =>
    scalar("select public.submit_driver_fuel_item($1,$2,$3,$4,$5,$6,$7) as value",
      [date, target, fuelId, version, key, amount, JSON.stringify([path])]);
  await db.query("update public.orders set date='2026-11-30',end_date='2026-11-30' where id=$1", [otherOrder]);
  await db.query("update public.driver_assignments set service_date='2026-11-30' where id=$1", [otherAssignment]);
  await assert.rejects(scalar("select public.submit_driver_fuel_item($1,$2,null,0,$3,1000,$4) as value",
      ["2026-11-30", otherAssignment, request(), JSON.stringify([paths[0]])]), /before 2026-12-01/);
  const firstKey = request();
  const first = await submit(null, 0, firstKey, 1000, paths[0]);
  assert.equal(first.status, "approved");
  assert.equal((await submit(null, 0, firstKey, 1000, paths[0])).id, first.id);
  const second = await submit(null, 0, request(), 2000, paths[1]);
  assert.equal((await day()).fuelCost, 3000);
  await db.query(`update public.driver_daily_fuel set first_submitted_at=
    date_trunc('day', clock_timestamp() at time zone 'Asia/Tokyo') at time zone 'Asia/Tokyo' where id=$1`, [first.id]);
  const editKey = request();
  const edited = await submit(first.id, first.version, editKey, 1400, paths[0]);
  assert.equal((await day()).fuelCost, 3400);
  assert.equal((await submit(first.id, first.version, editKey, 1400, paths[0])).id, first.id);
  assert.equal((await day()).fuelCost, 3400);
  await assert.rejects(submit(null, 0, request(), 1000, paths[0]), /Receipt already used/);
  await assert.rejects(submit(first.id, edited.version, request(), 1500, paths[0], otherAssignment), /Active own fuel day required/);
  await db.query(`update public.driver_daily_fuel set first_submitted_at=
    (date_trunc('day', clock_timestamp() at time zone 'Asia/Tokyo') at time zone 'Asia/Tokyo')-interval '1 microsecond'
    where id=$1`, [second.id]);
  await assert.rejects(submit(second.id, second.version, request(), 2200, paths[1]), /deadline passed/);
  assert.equal((await day()).fuelCost, 3400);
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},fuelCost}','5000') where id='${order}'`);
  await assert.rejects(submit(first.id, edited.version, request(), 1500, paths[0]), /Fuel account changed/);
  assert.equal((await day()).fuelCost, 5000);
});

test("unassigned December order fuel posts once and preserves receipts, ownership and account safeguards", async t => {
  const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date());
  const { db, scalar, day, request } = await fixture(t, { reviewWorkflow: true, serviceDate: date });
  await db.exec(`
    delete from public.driver_assignments where id='${assignment}';
    alter table public.orders add column time text not null default '09:00', add column notes text not null default '';
    alter table public.driver_assignments add column version bigint not null default 1,
      add column revoked_at timestamptz, add column created_by uuid;
    alter table public.driver_auth_links add column user_id uuid, add column region_id uuid, add column status text;
    update public.driver_auth_links set user_id='${driver}',region_id='${region}',status='active';
    alter table public.profiles add column account_type text, add column role text;
    update public.profiles set account_type='driver',role='user';
    alter table public.driver_historical_finance_links add column created_by uuid;
    alter table public.driver_historical_finance_links add unique(order_id,service_date,driver_id);
    alter table public.driver_historical_finance_links add unique(id,driver_id,region_id);
    create table public.driver_assignment_events(assignment_id uuid,actor_user_id uuid,event_type text);
    create function public.service_driver_name(o public.orders, day date) returns text
      language sql as $$select coalesce(o.finance_by_date->day::text->>'driver',o.driver)$$;
    create function public.service_vehicle_name(o public.orders, day date) returns text language sql as $$select o.vehicle$$;
    create function public.service_vehicle_plate(o public.orders, day date) returns text language sql as $$select o.vehicle_plate$$;
    drop function public.driver_historical_orders(date);
  `);
  await db.exec(definition(read("20261114000000_driver_historical_orders"), "driver_historical_orders"));
  await db.exec(definition(historical, "ensure_driver_historical_finance_links"));
  await db.exec(read("20261225000000_historical_advance_confirmation"));
  await db.exec(read("20261226000000_fuel_receipt_conflict"));
  await db.exec(read("20261227000000_fuel_retry_account_conflict"));
  await db.exec(read("20270103000000_fuel_manual_amount_source"));
  await db.exec("alter table public.driver_daily_fuel_events add column occurred_at timestamptz not null default now()");
  await db.exec(read("20270106000000_driver_fuel_multiple_items"));
  await db.exec(read("20270109000000_historical_advance_review_identity"));
  await db.exec(read("20270110000000_driver_unassigned_order_visibility"));
  await db.exec(definition(pwa, "sync_driver_order"));
  await db.exec(definition(pwa, "sync_driver_order_change"));
  await db.exec(read("20270111000000_unassigned_driver_fuel"));
  await db.exec(definition(historical, "staff_order_receipts"));
  await db.exec("alter function public.staff_order_receipts(uuid,date) rename to staff_order_driver_receipts");
  await db.exec(definition(historical, "can_read_approved_order_receipt"));
  await db.exec(definition(pwa, "admin_driver_daily_fuel"));
  await db.exec(definition(read("20261118000000_order_cascade_delete"), "delete_orders_with_related_data"));
  const projectionMigration = read("20261229000000_admin_order_advance_projections");
  await db.exec(projectionMigration.slice(projectionMigration.indexOf("do $patch$")));
  await db.exec(`
    alter table public.driver_finance_events add column historical_link_id uuid;
    create table public.driver_daily_reports(id uuid,header jsonb);
    create table public.driver_report_events(report_id uuid);
    create table public.admin_order_advance_items(order_id uuid,receipts jsonb);
    create table public.admin_order_advance_events(order_id uuid);
  `);
  await db.exec(read("20270112000000_unassigned_fuel_receipts"));
  await db.exec(read("20270114000000_historical_fuel_delete_scope"));
  await db.exec(read("20270114000000_historical_fuel_delete_scope"));
  await db.query("update public.orders set finance_by_date=jsonb_set(finance_by_date,$2,'0') where id=$1",
    [order, [date, "fuelCost"]]);
  const path = `${driver}/${date}/${expenseId}.jpg`;
  await db.query("insert into storage.objects values('driver-fuel-receipts',$1)", [path]);
  const submit = (fuelId, version, key, amount, subject = link) =>
    scalar("select public.submit_driver_fuel_item($1,$2,$3,$4,$5,$6,$7) as value",
      [date, subject, fuelId, version, key, amount, JSON.stringify([path])]);
  assert.equal(await scalar("select public.can_access_driver_fuel_receipt($1,true) as value", [path]), true);
  await assert.rejects(submit(null, 0, request(), 1000, ids[9]), /Active own fuel day required/);
  await db.query("update public.orders set date='2026-11-30' where id=$1", [order]);
  await assert.rejects(submit(null, 0, request(), 1000), /Active own fuel day required/);
  await db.query("update public.orders set date=$2 where id=$1", [order, date]);
  await db.exec(`create trigger sync_driver_order_after_change after insert or update on public.orders
    for each row execute function public.sync_driver_order_change()`);
  const key = request();
  const first = await submit(null, 0, key, 1000);
  assert.equal(first.status, "approved");
  assert.equal(first.assignmentId, link);
  assert.equal((await day()).fuelCost, 1000);
  assert.equal(await scalar("select count(*)::int as value from public.driver_assignments where order_id=$1", [order]), 0);
  assert.equal((await scalar("select public.driver_historical_finance_data_v2($1) as value", [date.slice(0,7)])).trips[0].assignmentId, link);
  assert.equal((await submit(null, 0, key, 1000)).id, first.id);
  assert.equal((await day()).fuelCost, 1000);
  const livePath = `${driver}/${date}/${ids[9]}.jpg`;
  await db.query("insert into storage.objects values('driver-fuel-receipts',$1)", [livePath]);
  await db.query("update public.orders set finance_by_date=jsonb_set(finance_by_date,$2,'0') where id=$1",
    [otherOrder, [date, "fuelCost"]]);
  const live = await scalar("select public.submit_driver_fuel_item($1,$2,null,0,$3,500,$4) as value",
    [date, otherAssignment, request(), JSON.stringify([livePath])]);
  assert.equal(live.status, "approved");
  assert.equal((await day(otherOrder)).fuelCost, 500);
  assert.equal((await scalar("select public.staff_order_driver_receipts($1,$2) as value", [order,date]))[0].path, path);
  assert.equal(await scalar("select public.can_read_approved_order_receipt('driver-fuel-receipts',$1) as value", [path]), true);
  assert.ok((await scalar("select public.admin_driver_daily_fuel($1) as value", [date.slice(0,7)]))
    .some(row => row.claim.id === first.id));
  await db.exec(`create or replace function public.is_admin() returns boolean language sql as $$select false$$;
    update public.profiles set region_id='${ids[9]}'`);
  assert.equal(await scalar("select public.can_read_approved_order_receipt('driver-fuel-receipts',$1) as value", [path]), false);
  await db.exec(`create or replace function public.is_admin() returns boolean language sql as $$select true$$;
    update public.profiles set region_id='${region}'`);
  await db.exec(`create or replace function public.driver_identity() returns table(driver_id uuid,region_id uuid,driver_name text)
    language sql as $$select '${ids[9]}'::uuid,'${region}'::uuid,'Other Driver'::text$$`);
  await assert.rejects(submit(first.id, first.version, request(), 1400), /Active own fuel day required/);
  await db.exec(`create or replace function public.driver_identity() returns table(driver_id uuid,region_id uuid,driver_name text)
    language sql as $$select '${driver}'::uuid,'${region}'::uuid,'Test Driver'::text$$`);
  await assert.rejects(submit(null, 0, request(), 1000), /Receipt already used/);
  const edited = await submit(first.id, first.version, request(), 1400);
  assert.equal(edited.version, first.version + 1);
  assert.equal((await day()).fuelCost, 1400);
  await db.query("update public.orders set finance_by_date=jsonb_set(finance_by_date,$2,'5000') where id=$1",
    [order, [date, "fuelCost"]]);
  await assert.rejects(submit(first.id, edited.version, request(), 1500), /Fuel account changed/);
  assert.equal((await day()).fuelCost, 5000);
  assert.equal(await scalar("select amount as value from public.driver_daily_fuel where id=$1", [first.id]), 1400);
  const removed = await scalar("select public.delete_orders_with_related_data(array[$1]::uuid[]) as value", [order]);
  assert.ok(removed.some(receipt => receipt.bucket === "driver-fuel-receipts" && receipt.path === path));
  assert.equal(await scalar("select count(*)::int as value from public.driver_daily_fuel where id=$1", [first.id]), 0);
  assert.equal(await scalar("select count(*)::int as value from public.driver_daily_fuel_events where fuel_id=$1", [first.id]), 0);
});

test("historical fuel deletion migration handles known snapshot and non-snapshot functions idempotently", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const base = definition(read("20261118000000_order_cascade_delete"), "delete_orders_with_related_data")
    .replace("create function", "create or replace function");
  const getDefinition = async () => (await db.query(
    "select pg_get_functiondef('public.delete_orders_with_related_data(uuid[])'::regprocedure) as definition"
  )).rows[0].definition;
  const migration = read("20270114000000_historical_fuel_delete_scope");
  const deletion = "delete from public.driver_daily_fuel_events";
  const snapshot = `perform 1 from public.driver_daily_fuel_events e
    where e.fuel_id in (select f.id from public.driver_daily_fuel f where f.assignment_id = any(assignment_ids));
  `;

  for (const withSnapshot of [false, true]) {
    await db.exec(withSnapshot ? base.replace(deletion, snapshot + deletion) : base);
    await db.exec(migration);
    const patched = await getDefinition();
    assert.match(patched, /where fuel\.assignment_id = any\(assignment_ids\)\s+or fuel\.historical_link_id = any\(historical_link_ids\)/);
    assert.match(patched, /select id from public\.driver_daily_fuel\s+where assignment_id = any\(assignment_ids\) or historical_link_id = any\(historical_link_ids\)/);
    assert.match(patched, /delete from public\.driver_daily_fuel where assignment_id = any\(assignment_ids\)\s+or historical_link_id = any\(historical_link_ids\)/);
    if (withSnapshot) {
      assert.match(patched, /select f\.id from public\.driver_daily_fuel f\s+where f\.assignment_id = any\(assignment_ids\) or f\.historical_link_id = any\(historical_link_ids\)/);
    }
    await db.exec(migration);
    assert.equal(await getDefinition(), patched);
  }

  await db.exec(base.replace(deletion, snapshot.replace("select f.id", "select f.id::uuid") + deletion));
  await assert.rejects(db.exec(migration), /Unexpected fuel event snapshot scope/);
  await db.exec("rollback");
  await db.exec(base.replace(deletion, "perform 1 from public.business_recovery_snapshots;\n  " + deletion));
  await assert.rejects(db.exec(migration), /Unexpected fuel event snapshot scope/);
});

test("multi-fuel migration preserves protected historical records and derives their first time from audit events", async t => {
  const { db, scalar } = await fixture(t, { reviewWorkflow: true });
  await db.exec("alter table public.driver_daily_fuel_events add column occurred_at timestamptz not null default now()");
  await db.exec(`insert into public.driver_daily_fuel(driver_id,region_id,service_date,assignment_id,baseline,status,amount,receipts,request_id)
    values('${driver}','${region}','${date}','${assignment}','{}','pending',2000,'[]','${ids[10]}')`);
  await db.exec(read("20261225000000_historical_advance_confirmation"));
  const before = await scalar("select to_jsonb(f) as value from public.driver_daily_fuel f");
  const eventCount = await scalar("select count(*)::int as value from public.driver_daily_fuel_events");
  await db.exec(read("20270106000000_driver_fuel_multiple_items"));
  const after = await scalar("select to_jsonb(f)-'first_submitted_at' as value from public.driver_daily_fuel f");
  assert.deepEqual(after, before);
  assert.equal(await scalar("select count(*)::int as value from public.driver_daily_fuel_events"), eventCount);
  assert.ok(await scalar("select public.driver_daily_fuel_json(f)->>'firstSubmittedAt' as value from public.driver_daily_fuel f"));
});

test("pending and rejected revisions have no old booked contribution; overtime posts immediately and recalculates both rates", async t => {
  const { db, day, advance } = await fixture(t);
  let c = await advance();
  await db.exec(`update public.driver_finance_claims set status='pending' where claim_id='${c.claim_id}';
    update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','100') where id='${order}';`);
  c = await advance({ version: c.version, amount: 800 });
  assert.equal((await day()).driverAdvanceCompanyReport, 900);
  await db.exec(`update public.driver_finance_claims set status='rejected' where claim_id='${c.claim_id}';
    update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','100') where id='${order}';`);
  c = await advance({ version: c.version, amount: 500 });
  assert.equal((await day()).driverAdvanceCompanyReport, 600);
  let overtime = await advance({ category: "overtime", hours: 2 });
  assert.equal(overtime.status, "approved");
  assert.equal((await day()).driverOvertimeHours, 2);
  assert.equal((await day()).driverOvertimeFee, 3000);
  assert.equal((await day()).overtimeRequestAmount, 4000);
  overtime = await advance({ category: "overtime", hours: 3, version: overtime.version });
  assert.equal(overtime.status, "approved");
  assert.equal((await day()).driverOvertimeHours, 3);
  assert.equal((await day()).driverOvertimeFee, 4500);
  assert.equal((await day()).overtimeRequestAmount, 6000);
  overtime = await advance({ category: "overtime", hours: 1.5, version: overtime.version });
  assert.equal(overtime.status, "approved");
  assert.equal((await day()).driverOvertimeHours, 1.5);
  assert.equal((await day()).driverOvertimeFee, 2250);
  assert.equal((await day()).overtimeRequestAmount, 3000);
  await advance({ category: "overtime", hours: 0, version: overtime.version });
  assert.equal((await day()).driverOvertimeFee, 0);
  assert.equal((await day()).overtimeRequestAmount, 0);
});

test("revisions roll back claim and money on underflow, overflow, changed overtime, driver or revoked assignment", async t => {
  const { db, scalar, day, advance, fuel } = await fixture(t);
  const c = await advance();
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','100') where id='${order}';`);
  await assert.rejects(advance({ version: c.version, amount: 2000 }), /Booked advance changed/);
  assert.equal(await scalar("select version as value from public.driver_finance_claims where category='company'"), c.version);
  assert.equal((await day()).driverAdvanceCompanyReport, 100);
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverAdvanceCompanyReport}','99999999999999') where id='${order}';`);
  await assert.rejects(advance({ version: c.version, amount: 2000 }), /Finance limit exceeded/);
  const f = await fuel();
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},fuelCost}','1') where id='${order}';`);
  await assert.rejects(fuel({ version: f.version, amount: 100 }), /Booked fuel changed/);
  assert.equal(await scalar("select version as value from public.driver_daily_fuel"), f.version);
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},fuelCost}','8000') where id='${order}';
    update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},fuelCost}','99999999999999') where id='${otherOrder}';`);
  await assert.rejects(fuel({ version: f.version, amount: 1, target: otherAssignment }), /Fuel cost limit exceeded/);
  assert.equal((await day()).fuelCost, 8000);
  const ot = await advance({ category: "overtime", hours: 2 });
  await db.exec(`update public.driver_finance_claims set status='approved' where claim_id='${ot.claim_id}';
    update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverOvertimeHours}','4') where id='${order}';`);
  await assert.rejects(advance({ category: "overtime", hours: 1, version: ot.version }), /Booked overtime changed/);
  await db.exec(`update public.orders set driver='Different Driver' where id='${order}';`);
  await assert.rejects(advance({ version: c.version }), /Order finance or driver changed/);
  await db.exec(`update public.driver_assignments set status='revoked' where id='${assignment}';`);
  await assert.rejects(advance({ version: c.version }), /own trip required/);
});

test("historical and formerly pending overtime replace existing hours, retry once and preserve other finances", async t => {
  const { db, scalar, day, advance, request } = await fixture(t);
  await db.exec(`update public.orders set finance_by_date=jsonb_set(finance_by_date,'{${date},driverOvertimeHours}','7') where id='${order}';`);
  const key = request();
  let c = await advance({ category: "overtime", history: true, hours: 1.25, key });
  assert.equal(c.status, "approved");
  assert.equal((await day()).driverOvertimeHours, 1.25);
  await advance({ category: "overtime", history: true, hours: 1.25, key });
  assert.equal((await day()).driverOvertimeHours, 1.25);
  await db.exec(`update public.driver_finance_claims set status='pending' where claim_id='${c.claim_id}';`);
  c = await advance({ category: "overtime", history: true, hours: 0.5, version: c.version });
  assert.equal(c.status, "approved");
  assert.equal((await day()).driverOvertimeFee, 750);
  assert.equal((await day()).overtimeRequestAmount, 1000);
  assert.equal((await day()).fixedWage, 5000);
  assert.equal((await day()).fuelCost, 2000);
  assert.ok(await scalar("select exists(select 1 from public.driver_finance_events where snapshot->>'category'='overtime') as value"));
});

test("receipt editing stays limited to own eligible trips and internal revision functions cannot be called by clients", async t => {
  const { db, scalar, advance, fuel } = await fixture(t);
  let c = await advance();
  const path = `${driver}/${assignment}/company/${expenseId}.jpg`;
  const fuelPath = `${driver}/${date}/${expenseId}.jpg`;
  const historyPath = `${driver}/${link}/trip/${expenseId}.jpg`;
  await db.query("insert into storage.objects values('driver-finance-receipts',$1),('driver-fuel-receipts',$2)", [path, fuelPath]);
  assert.equal(await scalar("select public.can_access_driver_receipt($1,true) as value", [path]), true);
  assert.equal(await scalar("select public.can_access_driver_receipt($1,true) as value", [historyPath]), true);
  assert.equal(await scalar("select public.can_access_driver_receipt($1,true) as value", [path.replace(driver, ids[18])]), false);
  c = await advance({ version: c.version, receipts: [path] });
  assert.deepEqual(c.expenses[0].receipts, [path]);
  c = await advance({ version: c.version, receipts: [] });
  assert.deepEqual(c.expenses[0].receipts, []);
  let f = await fuel();
  assert.equal(await scalar("select public.can_access_driver_fuel_receipt($1,true) as value", [fuelPath]), true);
  f = await fuel({ version: f.version, receipts: [fuelPath] });
  assert.deepEqual(f.receipts, [fuelPath]);
  assert.equal(await scalar("select has_function_privilege('authenticated','public.apply_driver_finance_revision(uuid,public.driver_finance_claims)','execute') as value"), false);
  assert.equal(await scalar("select has_function_privilege('authenticated','public.apply_driver_fuel_revision(uuid,public.driver_daily_fuel)','execute') as value"), false);
  await db.exec(`update public.driver_assignments set status='revoked' where id='${assignment}';`);
  assert.equal(await scalar("select public.can_access_driver_receipt($1,true) as value", [path]), false);
  assert.equal(await scalar("select public.can_access_driver_fuel_receipt($1,true) as value", [fuelPath]), true);
  await db.exec(`update public.driver_assignments set status='revoked';`);
  assert.equal(await scalar("select public.can_access_driver_fuel_receipt($1,true) as value", [fuelPath]), false);
});
