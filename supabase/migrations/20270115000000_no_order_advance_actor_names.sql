begin;

set local lock_timeout = '3s';
set local statement_timeout = '30s';

create function public.admin_driver_no_order_advances_v2(
  target_month text,
  target_region uuid default null,
  target_date date default null,
  target_driver uuid default null,
  target_vehicle uuid default null,
  target_status text default null
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  claims jsonb;
begin
  if not public.is_admin() then raise exception 'Admin required' using errcode = '42501'; end if;
  claims := public.admin_driver_no_order_advances(
    target_month, target_region, target_date, target_driver, target_vehicle, target_status
  );

  return coalesce((
    select jsonb_agg(
      jsonb_set(claim.value, '{events}', coalesce((
        select jsonb_agg(
          event.value || jsonb_build_object('actorName',
            case when event.value->>'actorId' is null then '系统'
              else coalesce(nullif(btrim(profile.full_name), ''), nullif(btrim(driver.name), ''), '未知账号')
            end
          ) order by event.ordinality
        )
        from jsonb_array_elements(claim.value->'events') with ordinality as event(value, ordinality)
        left join public.profiles profile on profile.id = (event.value->>'actorId')::uuid
        left join public.driver_auth_links link on link.user_id = profile.id
        left join public.drivers driver on driver.id = link.driver_id and driver.region_id = link.region_id
      ), '[]'::jsonb)) order by claim.ordinality
    )
    from jsonb_array_elements(claims) with ordinality as claim(value, ordinality)
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.admin_driver_no_order_advances_v2(text, uuid, date, uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.admin_driver_no_order_advances_v2(text, uuid, date, uuid, uuid, text)
  to authenticated;

commit;
