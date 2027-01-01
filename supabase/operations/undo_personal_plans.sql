-- Return to one schedule for everyone, managed by the admin.
-- This is one statement, so a failed check leaves everything unchanged in any SQL tool.
do $operation$
declare
  definition text := pg_get_functiondef('public.tt_rpc(text,jsonb,text,text)'::regprocedure);
  rule text[];
  owner_id integer := (select id from tt_private.members where role='owner');
  last_personal_id integer;
begin
  perform pg_advisory_xact_lock(27417017);
  if exists(select 1 from tt_private.blocks b where not exists(
    select 1 from tt_private.blocks shared where shared.member_id=owner_id
      and (shared.plan_key,shared.start,shared."end")=(b.plan_key,b.start,b."end"))) then
    raise exception 'A member has a block the admin does not, so undoing this would lose their workouts.';
  end if;
  alter table tt_private.logs drop constraint logs_member_block_fkey;
  -- New IDs make pages opened before the undo reload before they can switch plans or save.
  select max(id) into last_personal_id from tt_private.blocks;
  insert into tt_private.blocks(member_id,plan_key,start,"end",weeks)
    select member_id,plan_key,start,"end",weeks from tt_private.blocks where member_id=owner_id order by start;
  update tt_private.logs l set block_id=shared.id from tt_private.blocks personal, tt_private.blocks shared
    where personal.id=l.block_id and shared.start=personal.start and shared.id>last_personal_id;
  delete from tt_private.blocks where id<=last_personal_id;
  -- An open admin page would otherwise schedule for everyone while saying only their own plan changes.
  delete from tt_private.sessions where member_id=owner_id;
  alter table tt_private.blocks drop column member_id;

  foreach rule slice 1 in array array[
    array[
      $rule$into blocks from tt_private.blocks bb where bb.member_id=m.id;$rule$,
      $rule$into blocks from tt_private.blocks bb;$rule$],
    array[
      $rule$'blocks',blocks,'logs',rows,
      'groupBlocks',(select coalesce(jsonb_agg(to_jsonb(bb)),'[]') from tt_private.blocks bb join tt_private.members mm on mm.id=bb.member_id
        where bb.start<=end_date and bb."end">=start_date and mm.removed_at is null)));$rule$,
      $rule$'blocks',blocks,'logs',rows));$rule$],
    array[
      $rule$where bb.member_id=m.id and bb.start<=log_date and bb."end">=log_date;$rule$,
      $rule$where bb.start<=log_date and bb."end">=log_date;$rule$],
    array[
      $rule$from tt_private.blocks where member_id=m.id and start<=log_date and "end">=log_date;$rule$,
      $rule$from tt_private.blocks where start<=log_date and "end">=log_date;$rule$],
    array[
      $rule$if m.role<>'owner' and p_action<>'block' then
    return tt_private.error(403,'Only Mike’s admin account can manage members and import plans.');$rule$,
      $rule$if m.role<>'owner' then
    return tt_private.error(403,'Only Mike’s admin account can manage members, plans, and training blocks.');$rule$],
    array[
      $rule$from tt_private.blocks where member_id=m.id and start<=end_date and "end">=start_date;$rule$,
      $rule$from tt_private.blocks where start<=end_date and "end">=start_date;$rule$],
    array[
      $rule$where l.member_id=m.id and l.date>=start_date and (e.value->>'done')::boolean)$rule$,
      $rule$where l.date>=start_date and (e.value->>'done')::boolean)$rule$],
    array[
      $rule$insert into tt_private.blocks(member_id,plan_key,start,"end",weeks) values(m.id,$rule$,
      $rule$insert into tt_private.blocks(plan_key,start,"end",weeks) values($rule$]
  ] loop
    if strpos(definition,rule[1])=0 then
      raise exception 'A schedule rule has changed. Review it before undoing this migration: %',rule[1];
    end if;
    definition := replace(definition,rule[1],rule[2]);
  end loop;
  execute definition;
end;
$operation$;
