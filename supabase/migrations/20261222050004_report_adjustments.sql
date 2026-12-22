begin;

-- Keep financial corrections on the same actor, preview, audit and retry path as
-- payments. Only the original domain routines may update a fee, allocation or result.
alter function garage_journal.run(text,jsonb,text,uuid) rename to run_posting;

create function garage_journal.change_order_value(p_action text,p_payload jsonb,p_reason text,p_id uuid)
returns jsonb language plpgsql set search_path=pg_catalog as $$
declare
  visit uuid:=(p_payload->>'order_id')::uuid;
  custom boolean:=(p_payload->>'custom')::boolean;
  mech uuid:=(p_payload->>'mechanic_id')::uuid;
  expected integer:=(p_payload->>'expected_version')::integer;
  amount bigint:=(p_payload->>'amount_kopeks')::bigint;
  person jsonb; work jsonb; saved jsonb; output jsonb; draft jsonb; current_row jsonb;
  base jsonb; changed jsonb; vehicle text;
  allowed text[];
  part integer; line integer;
  slot text[]; target_key text;
  rent_id uuid:=(p_payload->>'rent_id')::uuid;
  other_id uuid:=(p_payload->>'other_id')::uuid;
  task uuid;
  -- Each nested routine gets a private idempotency key. Only the outer receipt
  -- can acknowledge a journal command, and old form submissions cannot alias it.
  internal_id uuid:=gen_random_uuid();
begin
  allowed:=case p_action
    when 'result_save' then array['order_id','custom','expected_version','expected_terms_version','result','source_token','rent_id','other_id']
    when 'film_save' then array['order_id','custom','expected_version','price_token','mode','amount_kopeks','works']
    when 'payroll_save' then array['order_id','custom','expected_token','mechanic_id','amount_kopeks','zero_confirmed']
    when 'custom_pay' then array['order_id','custom','expected_version','work_id','mechanic_id','amount_kopeks','zero_confirmed','field','line']
    when 'legacy_pay' then array['order_id','custom','task_id','expected_version','amounts','zero_confirmed']
  end;
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  if allowed is null or jsonb_typeof(p_payload) is distinct from 'object' or p_payload-allowed<>'{}'::jsonb
      or visit is null or custom is null or jsonb_typeof(p_payload->'custom') is distinct from 'boolean'
      or (p_action='custom_pay' and not custom) or (p_action not in ('custom_pay','result_save') and custom)
      or (p_action<>'payroll_save' and (expected is null or expected<0))
      or (amount is not null and (jsonb_typeof(p_payload->'amount_kopeks')<>'number' or (p_payload->>'amount_kopeks')!~'^[0-9]{1,12}$'))
      or (p_action in ('payroll_save','custom_pay') and not p_payload?'amount_kopeks')
      or (p_action in ('payroll_save','custom_pay') and amount=0 and p_payload->'zero_confirmed' is distinct from 'true'::jsonb)
  then raise exception using errcode='22023',message='Invalid financial adjustment.'; end if;

  if custom then
    select c.vehicle into vehicle from garage_custom.orders c where c.id=visit and c.owner_id=auth.uid()
      and c.deleted_at is null for update;
  else
    select o.vehicle into vehicle from public.garage_orders o where o.id=visit and o.deleted_at is null for update;
  end if;
  if not found then raise exception using errcode='42501',message='Visit unavailable.'; end if;
  base:=jsonb_build_object('order_id',visit,'custom',custom,'vehicle',vehicle);

  case p_action
    when 'result_save' then
      current_row:=garage_journal.reference(visit,custom);
      if p_payload->>'source_token' is distinct from md5((current_row->'reference')::text) then
        raise exception using errcode='40001',message='Source amounts changed.',
          detail=jsonb_build_object('current',current_row->'reference')::text;
      end if;
      saved:=nullif(current_row->'saved','null');
      perform garage_journal.assert_version(saved,expected,p_payload);
      if exists(select from garage_journal.result_sources s
        where (case when custom then s.custom_order_id else s.standard_order_id end)=visit
          and s.owner_id<>auth.uid() and (s.rent_id is not null or s.other_id is not null)) then
        raise exception using errcode='42501',message='This result has private allocations.';
      end if;
      if (current_row->>'rent_id' is not null and not p_payload?'rent_id')
         or (current_row->>'other_id' is not null and not p_payload?'other_id') then
        raise exception using errcode='40001',message='Check linked expenses.';
      end if;
      delete from garage_journal.result_sources s
        where (case when custom then s.custom_order_id else s.standard_order_id end)=visit;
      output:=garage_results.save_order(visit,custom,expected,p_payload->'result',internal_id,
        (p_payload->>'expected_terms_version')::integer);
      if saved is not null and saved=output then
        if (current_row->>'rent_id')::uuid is not distinct from rent_id
          and (current_row->>'other_id')::uuid is not distinct from other_id
          and current_row->'confirmed_reference' is not distinct from current_row->'reference' then
          raise exception using errcode='22023',message='No change.';
        end if;
        -- Reassigning an unchanged monetary amount is still a new version.
        update garage_results.orders r set version=version+1,updated_at=clock_timestamp(),updated_by=auth.uid()
          where (case when custom then r.custom_order_id else r.standard_order_id end)=visit
          returning garage_results.order_value(r) into output;
      end if;
      insert into garage_journal.result_sources(standard_order_id,custom_order_id,owner_id,result_version,basis,rent_id,other_id)
        values(case when not custom then visit end,case when custom then visit end,
          auth.uid(),(output->>'version')::integer,current_row->'reference',rent_id,other_id);
      perform garage_journal.check_cost_split(rent_id);
      perform garage_journal.check_cost_split(other_id);
      saved:=saved||jsonb_build_object('rent_id',current_row->'rent_id','other_id',current_row->'other_id',
        'rent_title',(select title from garage_journal.expenses where id=(current_row->>'rent_id')::uuid),
        'other_title',(select title from garage_journal.expenses where id=(current_row->>'other_id')::uuid));
      output:=output||jsonb_build_object('rent_id',rent_id,'other_id',other_id,
        'rent_title',(select title from garage_journal.expenses where id=rent_id),
        'other_title',(select title from garage_journal.expenses where id=other_id));
      -- When a source was edited elsewhere, keep the previously acknowledged
      -- basis in the audit. An older result need not have an original basis.
      saved:=saved||jsonb_build_object('reference',current_row->'confirmed_reference');
      output:=output||jsonb_build_object('reference',current_row->'reference');
    when 'film_save' then
      if not (p_payload?&array['amount_kopeks','mode','price_token','works']) then
        raise exception using errcode='22023',message='Missing film values.';
      end if;
      current_row:=garage_pay.order_film(visit);
      changed:=garage_pay.save_order_film(visit,expected,p_payload->>'price_token',p_payload->>'mode',
        amount,p_payload->'works',internal_id);
      saved:=jsonb_build_object('version',current_row->'version','mode',current_row->'mode',
        'amount_kopeks',garage_journal.film_amount(current_row),'lines',current_row->'lines');
      output:=jsonb_build_object('version',changed->'version','mode',changed->'mode',
        'amount_kopeks',garage_journal.film_amount(changed),'lines',changed->'lines');
    when 'payroll_save' then
      current_row:=garage_payroll.read_order(visit);
      if current_row->'closed' is distinct from 'true'::jsonb or mech is null then
        raise exception using errcode='55000',message='A saved order payroll is required.';
      end if;
      select p into person from jsonb_array_elements(current_row->'people') p where p->>'mechanic_id'=mech::text;
      if not found then raise exception using errcode='22023',message='Unknown payroll participant.'; end if;
      select coalesce(jsonb_agg(jsonb_build_object('mechanic_id',p->'mechanic_id','kopeks',p->'override_kopeks')),'[]')
        into draft from jsonb_array_elements(current_row->'people') p
        where p->>'mechanic_id'<>mech::text and p->>'override_kopeks' is not null;
      if amount is not null then
        draft:=draft||jsonb_build_array(jsonb_build_object('mechanic_id',mech,'kopeks',amount));
      end if;
      changed:=garage_payroll.save_order(visit,p_payload->>'expected_token',
        array(select jsonb_array_elements_text(current_row->'prep_ids')::uuid),
        array(select jsonb_array_elements_text(current_row->'heat_ids')::uuid),draft,
        (current_row->>'override_reserve_kopeks')::bigint,(current_row->>'override_additional_kopeks')::bigint,internal_id);
      select p into strict output from jsonb_array_elements(changed->'people') p where p->>'mechanic_id'=mech::text;
      saved:=jsonb_build_object('amount_kopeks',person->'kopeks','version',current_row->'version',
        'total_kopeks',current_row->'total_kopeks','override_kopeks',person->'override_kopeks');
      output:=jsonb_build_object('amount_kopeks',output->'kopeks','version',changed->'version',
        'total_kopeks',changed->'total_kopeks','override_kopeks',output->'override_kopeks');
      base:=base||jsonb_build_object('payee',person->'name','mechanic_id',mech);
    when 'legacy_pay' then
      task:=(p_payload->>'task_id')::uuid;
      select i.version,t.work_name,r.pool_kopeks into part,target_key,amount
      from garage_pay.items i join public.garage_order_tasks t on t.id=i.task_id
      join garage_payroll.legacy_orders l on l.id=t.order_id
      left join garage_pay.revisions r on r.task_id=i.task_id and r.version=i.version
      where i.task_id=task and t.order_id=visit for update of i;
      if not found then raise exception using errcode='22023',message='Unknown historical task.'; end if;
      base:=base||jsonb_build_object('task_id',task,'work_name',target_key);
      saved:=jsonb_build_object('version',part,'amount_kopeks',amount,'shares',(
        select shares from garage_pay.revisions where task_id=task and version=part));
      line:=garage_pay.save_amounts(task,expected,p_payload->'amounts',p_reason,
        p_payload->'zero_confirmed'='true',internal_id);
      select jsonb_build_object('amount_kopeks',r.pool_kopeks,'version',r.version,'shares',r.shares)
        into output from garage_pay.revisions r where r.task_id=task and r.version=line;
    when 'custom_pay' then
      current_row:=garage_custom.read_orders(visit);
      if current_row->>'status'<>'closed' or amount is null then
        raise exception using errcode='55000',message='A closed custom visit and an amount are required.';
      end if;
      target_key:=p_payload->>'field';
      if target_key='works' then
        select ord::int-1,w into part,work from jsonb_array_elements(current_row->'works') with ordinality as x(w,ord)
          where w->>'id'=p_payload->>'work_id';
        select ord::int-1,p into line,person from jsonb_array_elements(work->'payments') with ordinality as x(p,ord)
          where p->>'mechanic_id'=mech::text;
        slot:=array['works',part::text,'payments',line::text,'kopeks'];
        base:=base||jsonb_build_object('work_id',work->'id','work_name',work->'name','mechanic_id',mech);
      elsif target_key in ('payments','allocations') then
        line:=(p_payload->>'line')::int;
        if line is null or line<0 then raise exception using errcode='22023',message='Invalid custom line.'; end if;
        person:=current_row->target_key->line;
        slot:=array[target_key,line::text,'kopeks'];
        base:=base||jsonb_build_object('field',target_key,'line',line);
      end if;
      if person is null then raise exception using errcode='22023',message='Invalid custom payment.'; end if;
      base:=base||jsonb_build_object('payee',person->'name');
      saved:=jsonb_build_object('version',current_row->'version','amount_kopeks',person->'kopeks');
      draft:=jsonb_set(current_row-array['id','updated_at','version','order_type','source'],slot,to_jsonb(amount),false);
      changed:=garage_custom.save_order(visit,expected,draft,internal_id);
      output:=jsonb_build_object('version',changed->'version','amount_kopeks',changed#>slot);
  end case;
  if output is null then raise exception using errcode='40001',message='Missing revision.'; end if;
  return jsonb_build_object('id',visit,'source_id',visit,'replacement_id',null,
    'before',case when saved is not null then base||saved end,'after',base||output,
    'reason_required',p_action not in ('film_save','result_save') or expected>0,
    'impact',jsonb_build_object('money_by_period','[]'::jsonb,'act_changes','[]'::jsonb,
      'recipients','[]'::jsonb,'expenses','[]'::jsonb));
end $$;

create function garage_journal.run(p_action text,p_payload jsonb,p_reason text,p_id uuid) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare change jsonb; balances jsonb; prior_month date; next_month date; before_work jsonb; effect jsonb;
begin
  if p_action='result_save' then
    select date_trunc('month',r.work_date::timestamp)::date into prior_month from garage_results.orders r
      where (case when (p_payload->>'custom')::boolean then r.custom_order_id else r.standard_order_id end)=(p_payload->>'order_id')::uuid;
    if not found then
      -- A first calculation also removes the unresolved visit from the
      -- original close month, which can differ from the work month.
      select date_trunc('month',v.closed_on::timestamp)::date into prior_month
        from garage_journal.unpriced_visits v
        where v.custom=(p_payload->>'custom')::boolean and v.order_id=(p_payload->>'order_id')::uuid;
    end if;
    next_month:=date_trunc('month',(p_payload#>>'{result,work_date}')::date::timestamp)::date;
  elsif p_action in ('expense_save','expense_void') then
    select e.period_start into prior_month from garage_journal.expenses e where e.owner_id=auth.uid() and e.id=(p_payload->>'id')::uuid;
    next_month:=(p_payload->>'period_start')::date;
  end if;
  if prior_month is not null or next_month is not null then
    select jsonb_agg(garage_journal.work_summary(m) order by m) into before_work
      from (select prior_month m union select next_month) d where m is not null;
  end if;
  if p_action in ('result_save','film_save','payroll_save','legacy_pay','custom_pay') then
    change:=garage_journal.change_order_value(p_action,p_payload,p_reason,p_id);
  else
    change:=garage_journal.run_posting(p_action,p_payload,p_reason,p_id);
  end if;
  if before_work is not null then
    select jsonb_agg(jsonb_build_object('before',w,'after',garage_journal.work_summary((w->>'period_start')::date))
      order by w->>'period_start') into effect from jsonb_array_elements(before_work) w;
    change:=jsonb_set(change,'{impact,work_by_period}',effect);
  end if;
  if p_action like 'cash_%' and change#>'{impact,recipients}'<>'[]'::jsonb then
    -- One lifetime balance at each affected month end, including earlier
    -- payouts, excluding later ones. Moving a disbursement can affect two dates.
    with events as (
      select (r->>'order_id')::uuid as oid,(r->>'custom')::boolean as custom,
        (r->>'mechanic_id')::uuid as person,r->>'payee' as name,(r->>'delta_kopeks')::numeric as delta,
        (r->>'sign')::int as count_delta,(r->>'period_start')::date as first_day
      from jsonb_array_elements(change#>'{impact,recipients}') r where r->>'kind'='mechanic'
    ), recipients as (
      select e.oid,e.custom,e.person,max(e.name) as name,period.first_day,
        sum(e.delta) as delta,sum(e.count_delta) as count_delta
      from events e join (select distinct first_day from events) period on e.first_day<=period.first_day
      group by e.oid,e.custom,e.person,period.first_day
    )
    select coalesce(jsonb_agg(jsonb_build_object('name',k.name,'vehicle',coalesce(a.vehicle,m.vehicle,
        change#>>'{before,vehicle}',change#>>'{after,vehicle}'),
      'period_start',k.first_day,
      'accrued',a.accrued_kopeks::text,
      'prior',case when m.cnt-k.count_delta>0 then (a.accrued_kopeks-coalesce(m.paid,0)+k.delta)::text end,
      'next',(a.accrued_kopeks-m.paid)::text) order by k.first_day,k.person,k.custom,k.oid),'[]') into balances
    from recipients k left join garage_journal.earnings a on a.order_id=k.oid and a.custom=k.custom and a.mechanic_id=k.person
      and a.closed_on<k.first_day+interval '1 month'
    cross join lateral (select sum(f.amount_kopeks) as paid,count(*) as cnt,max(f.vehicle) as vehicle
      from garage_journal.flow f where f.order_id=k.oid and f.custom=k.custom and f.mechanic_id=k.person
        and f.kind='mechanic' and f.voided_at is null and f.moved_on<k.first_day+interval '1 month') m;
    change:=jsonb_set(change,'{impact,balances}',balances);
  end if;
  return change;
end $$;
revoke all on function garage_journal.change_order_value(text,jsonb,text,uuid),garage_journal.run(text,jsonb,text,uuid)
  from public,anon,authenticated,service_role;

insert into public.garage_schema_migrations(version) values('20261222050004');
notify pgrst,'reload schema';
commit;
