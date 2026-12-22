import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const migration = readFileSync(new URL("../supabase/migrations/20270120000000_company_guest_accounts.sql", import.meta.url), "utf8");
const ids = { h: "60000000-0000-4000-8000-000000000003", t: "60000000-0000-4000-8000-000000000001",
  own: "40000000-0000-4000-8000-000000000001", other: "40000000-0000-4000-8000-000000000002",
  admin: "90000000-0000-4000-8000-000000000001", user: "90000000-0000-4000-8000-000000000002",
  company: "90000000-0000-4000-8000-000000000003", guest: "90000000-0000-4000-8000-000000000004",
  order: "50000000-0000-4000-8000-000000000001", otherOrder: "50000000-0000-4000-8000-000000000002" };

async function fixture(t) {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create schema auth;
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid',true),'')::uuid $$;
    create table public.regions(id uuid primary key,name text);
    create table public.companies(id uuid primary key,region_id uuid,name text);
    create table public.profiles(id uuid primary key,region_id uuid,company text,role text check(role in ('admin','user')),account_type text default 'staff');
    create table public.orders(id uuid primary key,region_id uuid,company text,order_source text);
    create table public.drivers(id uuid primary key,region_id uuid,company_name text);
    create table public.vehicles(id uuid primary key,region_id uuid,owner_company text);
    create table public.order_sources(id uuid primary key,region_id uuid,company_name text);
    create table public.vehicle_monthly_finances(id uuid primary key,region_id uuid,vehicle_id uuid);
    create table public.balance_expense_items(id uuid primary key,region_id uuid,company_name text);
    create table public.driver_wage_items(id uuid primary key,region_id uuid,company_name text);
    create table public.invoice_numbers(order_id uuid,company_id uuid,serial_number bigint);
    create function public.delete_orders_with_related_data(target_order_ids uuid[]) returns jsonb language plpgsql as $$
      declare ids uuid[]; begin select array_agg(distinct target_order_id) into ids from unnest(target_order_ids) item(target_order_id); return '[]'::jsonb; end; $$;
    create function public.current_region_id() returns uuid language sql stable as $$
      select region_id from public.profiles where id=auth.uid() $$;
    grant usage on schema public,auth to authenticated;
  `);
  for (const table of ["regions","companies","profiles","orders","drivers","vehicles","order_sources","vehicle_monthly_finances","balance_expense_items","driver_wage_items"]) {
    await db.exec(`alter table public.${table} enable row level security; grant select,insert,update,delete on public.${table} to authenticated;`);
  }
  await db.exec(`grant execute on function public.current_region_id() to authenticated;
    create policy baseline on public.regions for select to authenticated using (id=public.current_region_id());
    create policy baseline on public.profiles for select to authenticated using (id=auth.uid());
  `);
  for (const table of ["companies","orders","drivers","vehicles","order_sources","vehicle_monthly_finances","balance_expense_items","driver_wage_items"]) {
    await db.exec(`create policy baseline on public.${table} for all to authenticated using (region_id=public.current_region_id()) with check (region_id=public.current_region_id());`);
  }
  await db.exec(migration);
  await db.exec(`insert into public.regions values ('${ids.h}','北海道'),('${ids.t}','东京');
    insert into public.companies values ('${ids.own}','${ids.h}','NTC'),('${ids.other}','${ids.h}','Other');
    insert into public.profiles(id,region_id,company,role) values
      ('${ids.admin}','${ids.h}','NTC','admin'),('${ids.user}','${ids.h}','NTC','user'),
      ('${ids.guest}','${ids.h}','NTC','guest');
    insert into public.profiles(id,region_id,company,company_id,role) values ('${ids.company}','${ids.h}','NTC','${ids.own}','company');
    insert into public.orders values ('${ids.order}','${ids.h}','NTC','Related'),('${ids.otherOrder}','${ids.h}','Other','Private');
    insert into public.drivers values ('${ids.order}','${ids.h}','NTC'),('${ids.otherOrder}','${ids.h}','Other');
    insert into public.vehicles values ('${ids.order}','${ids.h}','NTC'),('${ids.otherOrder}','${ids.h}','Other');
    insert into public.order_sources values ('${ids.order}','${ids.h}','Related'),('${ids.otherOrder}','${ids.h}','Private');
    insert into public.vehicle_monthly_finances values ('${ids.order}','${ids.h}','${ids.order}'),('${ids.otherOrder}','${ids.h}','${ids.otherOrder}');
    insert into public.balance_expense_items values ('${ids.order}','${ids.h}','NTC'),('${ids.otherOrder}','${ids.h}','Other');
    insert into public.driver_wage_items values ('${ids.order}','${ids.h}','NTC'),('${ids.otherOrder}','${ids.h}','Other');`);
  const as = role => db.exec(`set role authenticated; set test.uid='${ids[role]}'`);
  const list = async table => (await db.query(`select id from public.${table} order by id`)).rows.map(row => row.id);
  return { db, as, list };
}

test("company sees only its own region/company across business and finance", async t => {
  const { db, as, list } = await fixture(t);
  await as("company");
  for (const table of ["orders","drivers","vehicles","order_sources","vehicle_monthly_finances","balance_expense_items","driver_wage_items"])
    assert.deepEqual(await list(table), [ids.order], table);
  assert.deepEqual(await list("companies"), [ids.own]);
  assert.deepEqual(await list("regions"), [ids.h]);
  assert.equal((await db.query("select public.company_can_access_order($1) own, public.company_can_access_order($2) other",
    [ids.order, ids.otherOrder])).rows[0].own, true);
  assert.equal((await db.query("select public.company_can_access_order($1) allowed", [ids.otherOrder])).rows[0].allowed, false);
  assert.match((await db.query("select pg_get_functiondef('public.delete_orders_with_related_data(uuid[])'::regprocedure) definition")).rows[0].definition,
    /Company order access required/);
});

test("guest sees global data but cannot mutate, and ordinary remains region-scoped", async t => {
  const { db, as, list } = await fixture(t);
  await as("guest");
  assert.deepEqual(await list("orders"), [ids.order, ids.otherOrder]);
  assert.deepEqual(await list("regions"), [ids.h, ids.t].sort());
  await assert.rejects(db.query("update public.orders set company='Changed' where id=$1", [ids.order]), /Guest accounts are read-only/);
  await as("user");
  assert.deepEqual(await list("orders"), [ids.order, ids.otherOrder]);
  assert.deepEqual(await list("balance_expense_items"), []);
  await as("company");
  await assert.rejects(db.query("insert into public.profiles(id,region_id,company,company_id,role) values($1,$2,'NTC',$3,'company')",
    ["90000000-0000-4000-8000-000000000099", ids.h, ids.own]), /permission denied|row-level security/);
});

test("company binding is unique and renames keep scoped legacy records synchronized", async t => {
  const { db } = await fixture(t);
  await assert.rejects(db.query("insert into public.profiles(id,region_id,company,company_id,role) values($1,$2,'NTC',$3,'company')",
    ["90000000-0000-4000-8000-000000000099", ids.h, ids.own]), /profiles_company_account_key/);
  await db.query("update public.companies set name='NTC Renamed' where id=$1", [ids.own]);
  assert.equal((await db.query("select company from public.orders where id=$1", [ids.order])).rows[0].company, "NTC Renamed");
  assert.equal((await db.query("select company from public.profiles where id=$1", [ids.company])).rows[0].company, "NTC Renamed");
  assert.equal((await db.query("select company_name from public.balance_expense_items where id=$1", [ids.order])).rows[0].company_name, "NTC Renamed");
});
