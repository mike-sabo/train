-- Let the admin switch plans partway through a block, and refuse saves from pages opened before the switch.
do $migration$
declare
  definition text := pg_get_functiondef('public.tt_rpc(text,jsonb,text,text)'::regprocedure);
  previous_schedule text := $rule$    if exists(select 1 from tt_private.blocks where start<=end_date and "end">=start_date) then
      return tt_private.error(409,'This block overlaps an existing training block. Choose a later start date.');
    end if;
    insert into tt_private.blocks$rule$;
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
  previous_save text := $rule$    if not found then return tt_private.error(400,'No training block is scheduled for this date.'); end if;$rule$;
  switched_save text := $rule$    if not found then return tt_private.error(400,'No training block is scheduled for this date.'); end if;
    if (p_payload->>'blockId')::integer<>b.id then
      return tt_private.error(409,'The plan for this day changed. Reload before saving again.');
    end if;$rule$;
begin
  if strpos(definition,previous_schedule)=0 or strpos(definition,previous_save)=0 then
    raise exception 'The scheduling or saving rules have changed. Review them before applying this migration.';
  end if;
  -- The undo script keeps the save rule, so do not add it twice.
  if strpos(definition,switched_save)=0 then
    definition := replace(definition,previous_save,switched_save);
  end if;
  execute replace(definition,previous_schedule,switched_schedule);
end;
$migration$;
