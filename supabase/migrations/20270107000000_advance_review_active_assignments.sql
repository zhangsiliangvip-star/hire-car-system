begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

do $patch$
declare
 definition text;
 needle text := 'a.status<>''completed''';
 match_position integer;
begin
 definition:=pg_get_functiondef('public.review_driver_advance(uuid,text,bigint,text,text,uuid)'::regprocedure);
 match_position:=position(needle in definition);
 if match_position=0 or position(needle in substring(definition from match_position+length(needle)))>0
 or position('a.status=''revoked''' in definition)>0 then
  raise exception 'Unexpected advance review assignment guard';
 end if;
 execute replace(definition,needle,'a.status=''revoked''');
end;
$patch$;

commit;
