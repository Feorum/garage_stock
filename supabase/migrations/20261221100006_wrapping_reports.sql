begin;

-- Keep the existing identity checks, proof of completion and manager notes.
-- Team percentages describe participation in one operation on one detail.
create or replace function garage_board.alfort_report_block(p_order uuid,p_number text) returns text
language sql stable set search_path=pg_catalog as $$
  with work as (
    select t.id,t.work_code,garage_board.alfort_report_work(t.work_code) label,
      case t.work_code when 'OPS_PREP' then '0' when 'OPS_HEAT' then '1' else t.work_code end sort,
      exists(select 1 from public.garage_task_completions c where c.order_id=p_order and c.task_id=t.id) evidenced
    from public.garage_order_tasks t where t.order_id=p_order and t.status='completed'
  ), roster as (
    select work.*,m.mechanic_id,btrim(p.name) name
    from work join public.garage_task_participants m on m.task_id=work.id and m.status='confirmed'
      and m.confirmation_origin in ('mechanic','owner_recorded') and m.confirmed_at is not null and m.departed_at is null
    join public.profiles p on p.id=m.mechanic_id and p.role='mechanic'
  ), film as (
    select id,work_code,garage_board.alfort_report_work(work_code) as part
    from public.garage_order_tasks
    where order_id=p_order and status<>'cancelled' and work_code ~ '^W(0[1-9]|1[0-8])$'
  ), detail as (
    select w.id,w.work_code,f.id as film_id,f.work_code as film_code,f.part,m.mechanic_id
    from film f join garage_board.wrapping_marks m on m.task_id=f.id
    join work w on w.work_code=case m.stage when 'prep' then 'OPS_PREP' else 'OPS_HEAT' end
  ), partial as (
    -- Keep the original shorthand if every part has the same crew, as
    -- well as for old closed orders without any detail-level evidence.
    select d.id from detail d group by d.id
    having count(*)<>(select count(*) from film)*(select count(*) from roster r where r.id=d.id)
  ), jobs as (
    select r.id,r.mechanic_id,r.name,r.label,r.sort,null::uuid as film_id
    from roster r where not exists(select from partial p where p.id=r.id)
    union all
    select r.id,r.mechanic_id,r.name,r.label||' ('||d.part||')',r.sort||d.film_code,d.film_id
    from partial p join detail d on d.id=p.id join roster r on r.id=d.id and r.mechanic_id=d.mechanic_id
  ), actual as (
    select jobs.*,count(*) over(partition by id,film_id) as team_size from jobs
  ), lines as (
    select mechanic_id,name,min(sort) first_work,
      name||' - '||string_agg(label||case team_size when 2 then ' 50%' when 3 then ' 33%' else '' end,', ' order by sort,id) line
    from actual group by mechanic_id,name
  )
  select '[Garage ALFORT '||p_number||']'||E'\n'||string_agg(line,E'\n' order by first_work,name collate "C",mechanic_id)||E'\n[/Garage ALFORT]'
  from lines
  having not exists(select from garage_board.wrapping_transition where order_id=p_order and needs_review)
    and not exists(select from detail d where d.part is null or not exists(
      select from roster r where r.id=d.id and r.mechanic_id=d.mechanic_id))
    and count(*)>0 and count(distinct garage_custom.fold_name(name))=count(*) and not exists (
    select from work w where not w.evidenced or w.label is null or not exists(select from actual a where a.id=w.id)
  ) and not exists (
    -- Never turn a mixed or unverifiable team into a smaller apparent team.
    select from work w join public.garage_task_participants p on p.task_id=w.id
    where p.status='confirmed' and p.departed_at is null
      and not exists(select from actual a where a.id=w.id and a.mechanic_id=p.mechanic_id)
  ) and not exists (
    select from actual a where a.team_size not between 1 and 3
      or length(a.name) not between 1 and 120 or a.name !~ '^[A-Za-zА-Яа-яЁё][A-Za-zА-Яа-яЁё. ''’\-]*$'
  ) and not exists (
    select from work group by work_code having count(*)>1
  )
$$;

-- Adding a second detail by an existing stage participant changes the report
-- even when the aggregate shadow and the primary job are unchanged.
create or replace function garage_board.alfort_direct_mark_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare parent_id uuid; current_source uuid;
begin
  select source_id into current_source from garage_board.alfort_direct_config where singleton;
  if current_source is null then return null; end if;
  if tg_table_name='garage_orders' then
    if old.status=new.status or new.status<>'closed' then return null; end if;
    parent_id:=new.id;
  elsif tg_table_name='wrapping_marks' then
    select order_id into parent_id from public.garage_order_tasks where
      id=case when tg_op='DELETE' then old.task_id else new.task_id end;
  elsif tg_table_name='garage_order_tasks' then
    if tg_op='UPDATE' and row(old.order_id,old.status,old.work_code) is not distinct from
      row(new.order_id,new.status,new.work_code) then return null; end if;
    parent_id:=case when tg_op='DELETE' then old.order_id else new.order_id end;
    -- Changing the scope can turn a once-global stage into a partial one.
    if (tg_op='INSERT' or old.status<>'completed') and (tg_op='DELETE' or new.status<>'completed')
      and not exists(select from garage_board.wrapping_marks m join public.garage_order_tasks t on t.id=m.task_id
        where t.order_id=parent_id) then return null; end if;
  else
    if tg_op='UPDATE' and row(old.task_id,old.mechanic_id,old.status,old.confirmation_origin,old.confirmed_at,old.departed_at)
      is not distinct from row(new.task_id,new.mechanic_id,new.status,new.confirmation_origin,new.confirmed_at,new.departed_at)
      then return null; end if;
    if not ((tg_op<>'INSERT' and old.status='confirmed') or (tg_op<>'DELETE' and new.status='confirmed')) then
      return null;
    end if;
    select order_id into parent_id from public.garage_order_tasks
      where id=case when tg_op='DELETE' then old.task_id else new.task_id end and status='completed';
  end if;
  if parent_id is null or not (
    exists(select from public.garage_sheet_orders where source_id=current_source and order_id=parent_id)
    or exists(select from public.garage_manager_intake where source_id=current_source and order_id=parent_id)
  ) then return null; end if;
  update garage_board.alfort_direct_dirty set seq=seq+1 where singleton;
  perform garage_board.alfort_direct_kick();
  return null;
end $$;
create constraint trigger garage_alfort_direct_stage_work after insert or delete on garage_board.wrapping_marks
  deferrable initially deferred for each row execute function garage_board.alfort_direct_mark_work();

insert into public.garage_schema_migrations(version) values('20261221100006');
notify pgrst,'reload schema';
commit;
