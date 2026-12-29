"""Verify photo Storage policies against real order access in disposable PostgreSQL."""
import json
from pathlib import Path
from runpy import run_path
from subprocess import CalledProcessError
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
workflow = run_path(str(ROOT / 'tests/test-team-workflow.py'))
OWNER, A, B, C = [workflow[name] for name in ('OWNER', 'A', 'B', 'C')]
MIGRATION = '20261126171123_custom_order_photos.sql'

# The shared test database provides Storage tables. Broad fixture grants let
# the photo tests distinguish RLS denials from table permission errors.
STORAGE_GRANTS = "grant select,insert,update,delete on storage.objects to authenticated,anon;"


def actor(db, subject, query, **params):
    return db.sql("begin;\n" + workflow['ROLE'] + "\n" + query + "\ncommit;", {'subject':subject, **params})


def insert(db, subject, name):
    actor(db, subject, "insert into storage.objects values ('garage-order-photos', :'name');", name=name)


def denied(call):
    try:
        call()
    except CalledProcessError as error:
        assert '42501' in error.stderr, error.stderr
    else:
        raise AssertionError('Expected the upload to be denied')


def visible(db, subject, order_id):
    return actor(db, subject, "select count(*) from storage.objects where name like :'id' || '/%';", id=order_id)


def remove(db, subject, photo):
    return actor(db, subject, "delete from storage.objects where bucket_id='garage-order-photos' "
                 "and name=:'photo' returning name;", photo=photo)


def run(db):
    db.sql(workflow['BOOTSTRAP'] + (ROOT / 'schema.sql').read_text() + workflow['GRANTS'] + STORAGE_GRANTS)
    for uid, name in workflow['PEOPLE'].items():
        db.sql("insert into auth.users values (:'id', :'email', jsonb_build_object('name', :'name'));",
               {'id':uid, 'email':uid + '@example.invalid', 'name':name})
    db.sql("update profiles set role='admin' where id=:'id';", {'id':OWNER})
    for migration in sorted((ROOT / 'supabase/migrations').glob('*.sql')):
        if migration.name <= MIGRATION:
            db.sql(migration.read_text())
    bucket = db.sql("select not public and file_size_limit=20971520 and not ('image/svg+xml'=any(allowed_mime_types)) "
                    "from storage.buckets where id='garage-order-photos';")
    assert bucket == 't'
    visit = {'vehicle':'Фото X50', 'vehicle_group_code':'VG02', 'source':'owner', 'priority':'normal'}
    for _ in range(2):
        db.rpc(OWNER, 'garage_save_team_order', p_mode='new', p_id=None, p_expected_version=None,
               p_order=visit, p_tasks=[{'work_code':'W01','assigned_to':A,'mechanic_ids':[A,B]}], p_request_id=str(uuid4()))
    orders = [o for o in db.rpc(OWNER,'garage_list_orders') if o['vehicle'] == visit['vehicle']]
    first, second = [o['id'] for o in orders]
    path = first + '/' + str(uuid4()) + '.jpg'
    insert(db, A, path)
    assert visible(db, B, first) == visible(db, OWNER, first) == '1'
    assert visible(db, B, second) == visible(db, C, first) == '0'
    denied(lambda: insert(db, C, first + '/' + str(uuid4()) + '.jpg'))
    denied(lambda: insert(db, B, first + '/other/file.jpg'))
    denied(lambda: insert(db, A, first + '/' + str(uuid4()) + '.svg'))
    assert db.sql("begin; set local role anon; select count(*) from storage.objects; rollback;") == '0'

    db.rpc(A,'garage_check_work',p_task_id=orders[0]['tasks'][0]['id'],p_request_id=str(uuid4()))
    def current():
        return next(o for o in db.rpc(OWNER,'garage_list_orders') if o['id']==first)
    db.rpc(A,'garage_submit_work',p_order_id=first,p_expected_version=current()['version'],p_request_id=str(uuid4()),p_note='')
    assert current()['vehicle_workflow']['state'] == 'review'
    insert(db, B, first + '/' + str(uuid4()) + '.png')
    insert(db, OWNER, first + '/' + str(uuid4()) + '.jpg')
    assert visible(db, A, first) == '3'
    db.rpc(OWNER,'garage_vehicle_action',p_order_id=first,p_action='close',p_expected_version=current()['version'],
           p_request_id=str(uuid4()),p_note='')
    assert visible(db, B, first) == visible(db, OWNER, first) == '3'
    denied(lambda: insert(db, B, first + '/' + str(uuid4()) + '.jpg'))
    denied(lambda: insert(db, OWNER, first + '/' + str(uuid4()) + '.jpg'))
    insert(db, OWNER, second + '/' + str(uuid4()) + '.jpg')
    assert visible(db, B, second) == '1'
    actor(db, OWNER, "select garage_order_action(:'id','cancel',:'version'::int,gen_random_uuid(),'Повторный визит отменён');",
          id=second, version=orders[1]['version'])
    db.sql("update profiles set active=false where id=:'id';", {'id':B})
    assert visible(db, B, first) == '0'

    custom = dict(vehicle='Кастомный заказ', visit_date='2026-11-26', services='Защита',
                  status='open', customer_kopeks=None, payments=[], allocations=[])
    saved = db.rpc(OWNER, 'garage_save_custom_order', p_order_id=None, p_expected_version=0,
                   p_order=custom, p_request_id=str(uuid4()))
    folder = 'custom/' + saved['id']
    custom_photo = folder + '/' + str(uuid4()) + '.jpg'
    insert(db, OWNER, custom_photo)
    assert visible(db, OWNER, folder) == '1'
    assert visible(db, A, folder) == '0'
    denied(lambda: insert(db, A, folder + '/' + str(uuid4()) + '.png'))
    denied(lambda: insert(db, OWNER, 'custom/' + first + '/' + str(uuid4()) + '.jpg'))
    db.sql("update profiles set role='admin' where id=:'id';", {'id':C})
    assert visible(db, C, folder) == '0'
    denied(lambda: insert(db, C, folder + '/' + str(uuid4()) + '.jpg'))
    db.rpc(OWNER, 'garage_save_custom_order', p_order_id=saved['id'], p_expected_version=saved['version'],
           p_order=dict(custom, status='closed'), p_request_id=str(uuid4()))
    assert visible(db, OWNER, folder) == '1'
    denied(lambda: insert(db, OWNER, folder + '/' + str(uuid4()) + '.jpg'))

    for migration in sorted((ROOT / 'supabase/migrations').glob('*.sql')):
        if migration.name > MIGRATION:
            db.sql(migration.read_text())
    owner_visit = dict(mode='grey', intake_source='owner', vehicle='Фото серого заказа', crew=[A],
                       customer_id=str(uuid4()), services=[dict(name='Учебная услуга', price=1000)],
                       new_customer=dict(kind='person', name='Тестов Тест Тестович', address='', signature='',
                                         unp='', postal='', representative='', basis=''))
    owner_visit_id = actor(db, OWNER,
                           "select garage_save_owner_visit(null,0,:'visit'::jsonb,gen_random_uuid())->>'order_id';",
                           visit=json.dumps(owner_visit))
    owner_visit_version = next(o['version'] for o in db.rpc(OWNER, 'garage_list_orders') if o['id'] == owner_visit_id)
    photo = owner_visit_id + '/' + str(uuid4()) + '.jpg'
    insert(db, OWNER, photo)
    assert visible(db, C, owner_visit_id) == '0'

    request = str(uuid4())
    cleanup = db.rpc(OWNER, 'garage_permanently_delete_order', p_order_id=owner_visit_id, p_custom=False,
                     p_expected_version=owner_visit_version, p_request_id=request)
    assert cleanup['photo_paths'] == [photo]
    assert visible(db, C, owner_visit_id) == '0', 'Another owner read a private visit photo during cleanup'
    assert remove(db, C, photo) == '', 'Another owner removed a private visit photo during cleanup'
    assert visible(db, OWNER, owner_visit_id) == '1' and remove(db, OWNER, photo) == photo
    assert db.rpc(OWNER, 'garage_permanently_delete_order', p_order_id=owner_visit_id, p_custom=False,
                  p_expected_version=owner_visit_version, p_request_id=request) == {'order_id': owner_visit_id}

    legacy_version = current()['version']
    cleanup = db.rpc(OWNER, 'garage_permanently_delete_order', p_order_id=first, p_custom=False,
                     p_expected_version=legacy_version, p_request_id=str(uuid4()))
    assert path in cleanup['photo_paths']
    assert visible(db, C, first) == '3' and remove(db, C, path) == path


if __name__ == '__main__':
    with workflow['Database']() as database:
        run(database)
    print('Passed photo Storage access, review upload, read-only closure and owner visit cleanup.')
