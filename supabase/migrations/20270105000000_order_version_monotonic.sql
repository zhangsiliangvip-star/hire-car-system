begin;
set local lock_timeout = '3s';
set local statement_timeout = '30s';

create function public.ensure_order_operation_version() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  previous_at timestamptz;
  next_at timestamptz;
  actor_name text;
begin
  if public.audit_business_snapshot(to_jsonb(new)) = public.audit_business_snapshot(to_jsonb(old)) then
    return new;
  end if;
  if new.last_operation is not distinct from old.last_operation then
    select coalesce(nullif(full_name, ''), email) into actor_name
      from public.profiles where id = auth.uid();
    new.last_operation := jsonb_build_object(
      'actorId', auth.uid(), 'actorName', coalesce(actor_name, '系统/数据库操作'), 'at', clock_timestamp());
  end if;
  previous_at := (old.last_operation->>'at')::timestamptz;
  next_at := (new.last_operation->>'at')::timestamptz;
  if previous_at is not null and (next_at is null or next_at <= previous_at) then
    new.last_operation := jsonb_set(new.last_operation, '{at}', to_jsonb(previous_at + interval '1 microsecond'));
  end if;
  return new;
end;
$$;
revoke all on function public.ensure_order_operation_version() from public, anon, authenticated;
create trigger zz_order_operation_version before update on public.orders
  for each row execute function public.ensure_order_operation_version();
commit;
