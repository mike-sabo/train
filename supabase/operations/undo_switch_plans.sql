-- Turn off plan switching from 20261231180000_switch_plans. Switches already made are not reversed,
-- and saves still need the current block so older pages cannot overwrite newer weights.
do $operation$
declare
  definition text := pg_get_functiondef('public.tt_rpc(text,jsonb,text,text)'::regprocedure);
  switched_schedule text := $rule$    select coalesce(jsonb_agg(id),'[]') into rows from tt_private.blocks where start<=end_date and "end">=start_date;
    if not (rows @> coalesce(p_payload->'replaces','[]') and coalesce(p_payload->'replaces','[]') @> rows) then
      return tt_private.error(409,'The training schedule changed. Reload before trying again.');
    end if;
    if rows<>'[]' then
      if start_date<(current_timestamp at time zone 'America/New_York')::date then
        return tt_private.error(400,'Choose today or a later date to switch plans.');
      end if;
      if exists(select 1 from tt_private.logs l, jsonb_each(l.body) e
        where l.date>=start_date and (e.value->>'done')::boolean) then
        return tt_private.error(409,'A workout on or after that date is already checked off. Choose a later start date.');
      end if;
      delete from tt_private.logs where date>=start_date and rows @> to_jsonb(block_id);
      delete from tt_private.blocks where start>=start_date and rows @> to_jsonb(id);
      update tt_private.blocks set "end"=start_date-1, weeks=(start_date-start+6)/7 where rows @> to_jsonb(id);
    end if;
    insert into tt_private.blocks$rule$;
  previous_schedule text := $rule$    if exists(select 1 from tt_private.blocks where start<=end_date and "end">=start_date) then
      return tt_private.error(409,'This block overlaps an existing training block. Choose a later start date.');
    end if;
    insert into tt_private.blocks$rule$;
begin
  if strpos(definition,switched_schedule)=0 then
    raise exception 'The scheduling rule has changed. Review it before undoing this migration.';
  end if;
  execute replace(definition,switched_schedule,previous_schedule);
end;
$operation$;
