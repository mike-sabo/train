-- Return to one schedule for everyone, managed by the admin. Run as one transaction.
do $check$
begin
  if exists(select 1 from tt_private.blocks b where not exists(
    select 1 from tt_private.blocks o join tt_private.members m on m.id=o.member_id
    where m.role='owner' and (o.plan_key,o.start,o."end")=(b.plan_key,b.start,b."end"))) then
    raise exception 'A member is on a different schedule from the admin, so undoing this would lose workouts.';
  end if;
end;
$check$;
update tt_private.logs l set block_id=shared.id from tt_private.blocks copy, tt_private.blocks shared
  where copy.id=l.block_id and shared.start=copy.start
    and shared.member_id=(select id from tt_private.members where role='owner');
delete from tt_private.blocks where member_id<>(select id from tt_private.members where role='owner');
alter table tt_private.blocks drop column member_id;

do $operation$
declare
  definition text := pg_get_functiondef('public.tt_rpc(text,jsonb,text,text)'::regprocedure);
  rule text[];
begin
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
