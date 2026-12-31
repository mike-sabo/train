-- Undo 20261231180000_switch_plans. Switches already made are not reversed.
do $operation$
declare
  definition text := pg_get_functiondef('public.tt_rpc(text,jsonb,text,text)'::regprocedure);
  switch_rule text := $rule$    if exists(select 1 from tt_private.blocks where start<=end_date and "end">=start_date) then
      if not coalesce((p_payload->>'replace')::boolean,false) then
        return tt_private.error(409,'This block overlaps an existing training block. Choose a later start date.');
      end if;
      if start_date<(current_timestamp at time zone 'America/New_York')::date then
        return tt_private.error(400,'Choose today or a later date to switch plans.');
      end if;
      if exists(select 1 from tt_private.logs l, jsonb_each(l.body) e
        where l.date>=start_date and (e.value->>'done')::boolean) then
        return tt_private.error(409,'A workout on or after that date is already checked off. Choose a later start date.');
      end if;
      delete from tt_private.logs where date>=start_date and block_id in
        (select id from tt_private.blocks where start<=end_date and "end">=start_date);
      delete from tt_private.blocks where start between start_date and end_date;
      update tt_private.blocks set "end"=start_date-1, weeks=(start_date-start+6)/7
        where start<start_date and "end">=start_date;
    end if;$rule$;
  previous_rule text := $rule$    if exists(select 1 from tt_private.blocks where start<=end_date and "end">=start_date) then
      return tt_private.error(409,'This block overlaps an existing training block. Choose a later start date.');
    end if;$rule$;
begin
  if strpos(definition,switch_rule)=0 then
    raise exception 'The block overlap rule has changed. Review it before undoing this migration.';
  end if;
  execute replace(definition,switch_rule,previous_rule);
end;
$operation$;
