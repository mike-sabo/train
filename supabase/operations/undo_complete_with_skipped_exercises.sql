-- Undo 20261231120000_complete_with_skipped_exercises. Saved workouts are not changed.
do $operation$
declare
  definition text := pg_get_functiondef('public.tt_rpc(text,jsonb,text,text)'::regprocedure);
  skipped_rule text := $rule$    if (p_payload->>'completed')::boolean and not exists(select 1 from jsonb_each(p_payload->'entries') e
      where (e.value->>'done')::boolean) then
      return tt_private.error(400,'Check off at least one exercise before completing your workout.');
    end if;$rule$;
  previous_rule text := $rule$    if (p_payload->>'completed')::boolean and exists(select 1 from jsonb_array_elements(day->'exercises') e
      where not coalesce((p_payload->'entries'->(e->>'id')->>'done')::boolean,false)) then
      return tt_private.error(400,'Check off each exercise before completing your workout.');
    end if;$rule$;
begin
  if strpos(definition,skipped_rule)=0 then
    raise exception 'The workout completion rule has changed. Review it before undoing this migration.';
  end if;
  execute replace(definition,skipped_rule,previous_rule);
end;
$operation$;
