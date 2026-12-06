begin;

-- Only the owner list needs names for the journal. Keep the saved work and
-- accrual records private and leave the detail API and cutover filter intact.
create or replace function public.garage_custom_orders(p_order_id uuid default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare listed jsonb;
begin
  listed:=garage_board.list_custom_before_alfort_cutover(p_order_id);
  if p_order_id is not null then return listed; end if;
  return coalesce((select jsonb_agg(item||jsonb_build_object('confirmed_performers',performers.names) order by position)
    from jsonb_array_elements(listed) with ordinality values_list(item,position)
    join garage_custom.orders o on o.id=(item->>'id')::uuid and o.owner_id=auth.uid()
    cross join lateral (
      select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name) order by work_position,member_position),'[]') as names
      from (
        select distinct on (member->>'mechanic_id') member->>'mechanic_id' as id,member->>'name' as name,
          work_position,member_position
        from jsonb_array_elements(o.works) with ordinality works_list(work,work_position)
        cross join lateral jsonb_array_elements(work->'payments') with ordinality work_members(member,member_position)
        order by member->>'mechanic_id',work_position,member_position
      ) confirmed
    ) performers
    where not exists(select from garage_board.alfort_cutovers a
      join garage_board.alfort_cutover_manifest m on m.cutover_id=a.id
      where a.reverted_at is null and m.custom and m.order_id=o.id)), '[]');
end $$;

insert into public.garage_schema_migrations(version) values('20261206173708');
commit;
