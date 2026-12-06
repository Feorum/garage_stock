begin;
-- Historical rows without an app order have no financial impact. Avoid
-- scanning acts, payroll and ledger rows for a null identifier on every poll.
alter function garage_board.alfort_order_impact(uuid) strict;
alter function garage_board.alfort_saved_order(uuid) strict;
insert into public.garage_schema_migrations(version) values('20261206110005');
commit;
