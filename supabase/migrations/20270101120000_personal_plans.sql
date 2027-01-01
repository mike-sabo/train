-- Give every member their own training schedule and let them switch plans themselves.
alter table tt_private.blocks add column member_id integer references tt_private.members(id);
update tt_private.blocks set member_id=(select id from tt_private.members where role='owner');
insert into tt_private.blocks(member_id,plan_key,start,"end",weeks)
  select m.id,b.plan_key,b.start,b."end",b.weeks from tt_private.members m cross join tt_private.blocks b
  where m.role<>'owner' order by m.id,b.start;
-- Shared blocks never overlapped, so the start date identifies each member's copy.
update tt_private.logs l set block_id=copy.id from tt_private.blocks shared, tt_private.blocks copy
  where shared.id=l.block_id and copy.start=shared.start and copy.member_id=l.member_id and copy.id<>shared.id;
alter table tt_private.blocks alter column member_id set not null;
create index blocks_member_start_idx on tt_private.blocks(member_id,start);
-- Reject a workout linked to someone else's block, including a save already running during this migration.
alter table tt_private.blocks add constraint blocks_id_member_key unique (id,member_id);
alter table tt_private.logs add constraint logs_member_block_fkey
  foreign key (block_id,member_id) references tt_private.blocks(id,member_id);

do $migration$
declare
  definition text := pg_get_functiondef('public.tt_rpc(text,jsonb,text,text)'::regprocedure);
  rule text[];
begin
  foreach rule slice 1 in array array[
    array[
      $rule$into blocks from tt_private.blocks bb;$rule$,
      $rule$into blocks from tt_private.blocks bb where bb.member_id=m.id;$rule$],
    array[
      $rule$'blocks',blocks,'logs',rows));$rule$,
      $rule$'blocks',blocks,'logs',rows,
      'groupBlocks',(select coalesce(jsonb_agg(to_jsonb(bb)),'[]') from tt_private.blocks bb join tt_private.members mm on mm.id=bb.member_id
        where bb.start<=end_date and bb."end">=start_date and mm.removed_at is null)));$rule$],
    array[
      $rule$where bb.start<=log_date and bb."end">=log_date;$rule$,
      $rule$where bb.member_id=m.id and bb.start<=log_date and bb."end">=log_date;$rule$],
    array[
      $rule$from tt_private.blocks where start<=log_date and "end">=log_date;$rule$,
      $rule$from tt_private.blocks where member_id=m.id and start<=log_date and "end">=log_date;$rule$],
    array[
      $rule$if m.role<>'owner' then
    return tt_private.error(403,'Only Mike’s admin account can manage members, plans, and training blocks.');$rule$,
      $rule$if m.role<>'owner' and p_action<>'block' then
    return tt_private.error(403,'Only Mike’s admin account can manage members and import plans.');$rule$],
    array[
      $rule$from tt_private.blocks where start<=end_date and "end">=start_date;$rule$,
      $rule$from tt_private.blocks where member_id=m.id and start<=end_date and "end">=start_date;$rule$],
    array[
      $rule$where l.date>=start_date and (e.value->>'done')::boolean)$rule$,
      $rule$where l.member_id=m.id and l.date>=start_date and (e.value->>'done')::boolean)$rule$],
    array[
      $rule$insert into tt_private.blocks(plan_key,start,"end",weeks) values($rule$,
      $rule$insert into tt_private.blocks(member_id,plan_key,start,"end",weeks) values(m.id,$rule$]
  ] loop
    if strpos(definition,rule[1])=0 then
      raise exception 'A schedule rule has changed. Review it before applying this migration: %',rule[1];
    end if;
    definition := replace(definition,rule[1],rule[2]);
  end loop;
  execute definition;
end;
$migration$;
