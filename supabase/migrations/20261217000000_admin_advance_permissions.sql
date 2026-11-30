begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

do $patch$
declare signature text; definition text; previous text;
begin
 foreach signature in array array[
  'public.staff_switch_advance_item(uuid,date,uuid,bigint,text,uuid)',
  'public.staff_delete_advance_item(uuid,date,uuid,bigint,uuid)'
 ] loop
  definition:=pg_get_functiondef(signature::regprocedure);
  previous:='if not public.is_staff() then raise exception ''Staff required'' using errcode=''42501''; end if;';
  if position(previous in definition)=0 then
   raise exception 'Unexpected advance permission definition: %',signature;
  end if;
  execute replace(definition,previous,
   'if not public.is_admin() then raise exception ''Admin required'' using errcode=''42501''; end if;');
 end loop;
end;
$patch$;

commit;
