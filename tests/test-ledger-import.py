"""Synthetic workbook and Google Sheets coverage for private ledger snapshots."""

from datetime import datetime
import base64
import gzip
import json
from pathlib import Path
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from zipfile import ZipFile

from openpyxl import Workbook
from openpyxl.comments import Comment
from openpyxl.utils.datetime import to_excel


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from ledger_import import build_payload, checksum, create_snapshot, ensure_private_directory


NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'


def c(address, value=None, *, kind='n', style=0, formula=None, shared=None):
    node = ET.Element('c', {'r': address, 't': kind, 's': str(style)})
    if formula is not None or shared is not None:
        f = ET.SubElement(node, 'f', shared or {})
        f.text = formula
    if kind == 'inlineStr':
        ET.SubElement(ET.SubElement(node, 'is'), 't').text = value
    elif value is not None:
        ET.SubElement(node, 'v').text = str(value)
    return node


def fixture(path, sheets, *, epoch_1904=False):
    """Handwritten synthetic ZIP fixture: no source workbook data is included."""
    book = ET.Element('workbook', {'xmlns': NS,
                      'xmlns:r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'})
    ET.SubElement(book, 'workbookPr', {'date1904': str(int(epoch_1904))})
    tabs = ET.SubElement(book, 'sheets')
    relationships = ET.Element('Relationships', {'xmlns': 'http://schemas.openxmlformats.org/package/2006/relationships'})
    with ZipFile(path, 'w') as archive:
        archive.writestr('xl/styles.xml', f'<styleSheet xmlns="{NS}"><numFmts count="1">'
            '<numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs count="2">'
            '<xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>')
        for index, (name, visibility, rows) in enumerate(sheets, 1):
            ET.SubElement(tabs, 'sheet', {'name': name, 'sheetId': str(index),
                          'r:id': f'rId{index}', 'state': visibility})
            ET.SubElement(relationships, 'Relationship', {'Id': f'rId{index}',
                          'Target': f'worksheets/sheet{index}.xml'})
            sheet = ET.Element('worksheet', {'xmlns': NS})
            data = ET.SubElement(sheet, 'sheetData')
            for number, cells in rows:
                row = ET.SubElement(data, 'row', {'r': str(number)})
                row.extend(cells)
            ET.SubElement(ET.SubElement(sheet, 'mergeCells'), 'mergeCell', {'ref': 'H1:I1'})
            archive.writestr(f'xl/worksheets/sheet{index}.xml', ET.tostring(sheet))
        archive.writestr('xl/workbook.xml', ET.tostring(book))
        archive.writestr('xl/_rels/workbook.xml.rels', ET.tostring(relationships))


def monthly_rows():
    serial = to_excel(datetime(2026, 11, 2))
    return [(1, [c('A1', 'Дата', kind='inlineStr'), c('B1', 'Цена', kind='inlineStr'),
                 c('C1', 'Название', kind='inlineStr')]),
            (2, [c('A2', serial, style=1), c('B2', 0), c('C2', 'Example', kind='inlineStr')]),
            (3, [c('B3', 5), c('C3', 'Second example', kind='inlineStr')]),
            (4, [c('D4', 0, formula='B4-SUM(E4:F4)'), c('H4'), c('I4')]),
            (5, [c('B5', 0, formula='SUM(B2:B2)')]),
            (7, [c('B7', 'Расходы', kind='inlineStr')]),
            (8, [c('A8', 'Сумма', kind='inlineStr'), c('C8', 'На что', kind='inlineStr')]),
            (9, [c('A9', 'USD', kind='inlineStr'), c('B9', 'BYN', kind='inlineStr')]),
            (10, [c('A10', 2), c('C10', 'Synthetic cost', kind='inlineStr')]),
            (12, [c('B12', 'Должники:', kind='inlineStr')]),
            (13, [c('A13', 'Дата', kind='inlineStr'), c('B13', 'Имя', kind='inlineStr'),
                  c('C13', 'За что', kind='inlineStr'), c('D13', 'USD', kind='inlineStr')])]


def google_response(grid, *, wrapped=False):
    response = {'spreadsheetId': 'synthetic', 'properties': {'title': 'Synthetic workbook'},
                'sheets': [{'properties': {'sheetId': 0, 'title': 'Synthetic sheet'}, 'data': grid}]}
    return {'structuredContent': response} if wrapped else response


def entered_text(value):
    return {'userEnteredValue': {'stringValue': value}, 'formattedValue': value}


class LedgerImportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        self.source = self.directory / 'synthetic.xlsx'

    def tearDown(self):
        # Windows read-only snapshots must be made writable before test cleanup.
        for p in self.directory.rglob('*'):
            if p.is_file():
                p.chmod(0o666)
        self.temp.cleanup()

    def parse(self, sheets, **kwargs):
        fixture(self.source, sheets, **kwargs)
        return build_payload(self.source, imported_at='2026-11-16T00:00:00+00:00')

    def google_source(self, grid, *, wrapped=False):
        source = self.directory / 'synthetic.json'
        source.write_bytes(json.dumps(google_response(grid, wrapped=wrapped), ensure_ascii=False).encode('utf-8'))
        return source

    def test_shared_formulas_cached_errors_and_exact_zero_retained(self):
        rows = [(1, [c('A1', '2026-11-02', kind='d'), c('B1', 1, kind='b'),
                     c('C1', 0), c('D1', '#REF!', kind='str'),
                     c('E1', 999, formula='C1+2', shared={'t': 'shared', 'si': '0', 'ref': 'E1:E2'})]),
                (2, [c('E2', 0, shared={'t': 'shared', 'si': '0'}),
                     c('F2', formula='1+1'), c('G2', '=HYPERLINK("x")', kind='inlineStr')])]
        payload = self.parse([('Extract', 'hidden', rows)])
        first, second = payload['sheets'][0]['rows']
        self.assertEqual(first['cells']['D']['type'], 'error')
        self.assertEqual(first['cells']['B']['value'], True)
        self.assertEqual(first['cells']['C']['value'], 0)
        self.assertEqual(first['cells']['E']['cached'], 999)
        self.assertEqual(first['cells']['E']['value'], 999)
        self.assertEqual(second['cells']['E']['formula'], '=C2+2')
        self.assertIsNone(second['cells']['F']['value'])
        self.assertIsNone(second['cells']['G']['formula'])
        self.assertEqual(second['metadata']['cell_sources']['E']['formula_attributes']['si'], '0')
        self.assertEqual(payload['metadata']['counts']['formula_cells'], 3)
        self.assertEqual(payload['metadata']['counts']['cached_errors'], 1)
        self.assertEqual(payload['sheets'][0]['visibility'], 'hidden')
        self.assertEqual(set(first['cells']['E']), {'value', 'type', 'formula', 'cached', 'format'})

    def test_physical_subtotal_retains_rows_omitted_by_sum_and_templates(self):
        payload = self.parse([('Ноябрь 2026', 'visible', monthly_rows())])
        sheet = payload['sheets'][0]
        by_row = {r['source_row']: r for r in sheet['rows']}
        self.assertEqual(by_row[1]['section'], 'source_headers')
        self.assertEqual(by_row[3]['section'], 'ledger')
        self.assertEqual(by_row[4]['section'], 'template')
        self.assertEqual(by_row[5]['section'], 'ledger_totals')
        warning = next(w for w in sheet['metadata']['warnings'] if w['code'] == 'subtotal_excludes_described_rows')
        self.assertEqual(warning['rows'], [3])
        self.assertTrue(sheet['metadata']['main_subtotal']['cached_matches_source_inputs'])
        expenses = next(s for s in sheet['metadata']['sections'] if s['kind'] == 'expenses')
        self.assertEqual((expenses['start_row'], expenses['end_row']), (7, 11))
        self.assertEqual(expenses['header_row'], 8)
        self.assertIn({'column': 'B', 'label': 'BYN'}, expenses['headers'])
        layout = json.loads(gzip.decompress(base64.b64decode(sheet['metadata']['layout']['data'])))
        self.assertEqual(layout['blank_cell_runs'][0]['range'], 'H4:I4')
        self.assertEqual(layout['merged_ranges'], ['H1:I1'])

    def test_shifted_headers_inferred_dates_missing_price_and_period_warnings(self):
        old = [(1, [c('A1', 'Цена', kind='inlineStr'), c('B1', 'Название', kind='inlineStr')]),
               (2, [c('A2', 3), c('B2', 'Older layout', kind='inlineStr')]),
               (3, [c('A3', 3, formula='SUM(A2:A2)')])]
        rows = monthly_rows()
        rows[0][1][0].find('is/t').text = ' '
        rows[1][1][0].find('v').text = str(to_excel(datetime(2026, 10, 31)))
        rows[2] = (3, [c('C3', 'Unpriced example', kind='inlineStr')])
        payload = self.parse([('Сентябрь', 'hidden', old), ('Ноябрь 2026', 'visible', rows)])
        older, current = payload['sheets']
        self.assertEqual(older['metadata']['price_column'], 'A')
        self.assertEqual(older['metadata']['name_column'], 'B')
        self.assertIsNone(older['metadata']['source_period']['year'])
        self.assertEqual(current['metadata']['date_column'], 'A')
        row2, row3 = current['rows'][1:3]
        self.assertEqual(row2['cells']['A']['value'], '2026-10-31')
        self.assertEqual(row2['metadata']['warnings'][0]['code'], 'date_outside_sheet_period')
        self.assertEqual(row3['metadata']['warnings'][0]['code'], 'missing_price')
        self.assertEqual(current['metadata']['warnings'][0]['code'], 'date_header_inferred')

    def test_1904_dates_and_non_month_views_are_separate(self):
        rows = [(1, [c('A1', 1, style=1)])]
        payload = self.parse([('Квартал 2021', 'hidden', rows)], epoch_1904=True)
        sheet = payload['sheets'][0]
        self.assertEqual(sheet['kind'], 'quarterly')
        self.assertEqual(sheet['rows'][0]['cells']['A']['value'], '1904-01-02')
        self.assertEqual(sheet['metadata']['warnings'][0]['code'], 'overlapping_source_view')

    def test_uncertain_boundaries_preserve_final_entry_and_unknown_labels(self):
        rows = monthly_rows()[:3]
        unknown = [(1, [c('F1', 'Unclassified source label', kind='inlineStr')]),
                   (2, [c('Z2', 17)])]
        payload = self.parse([('Ноябрь 2026', 'visible', rows), ('Other source', 'hidden', unknown)])
        monthly, other = payload['sheets']
        self.assertEqual(monthly['rows'][-1]['source_row'], 3)
        self.assertEqual(monthly['rows'][-1]['section'], 'ledger')
        self.assertTrue(any(w['code'] == 'main_boundary_uncertain' for w in monthly['metadata']['warnings']))
        self.assertEqual(other['kind'], 'unclassified')
        self.assertEqual(other['metadata']['headers'], [{'column': 'F', 'label': 'Unclassified source label'}])
        self.assertEqual(other['rows'][-1]['cells']['Z']['value'], 17)

    def test_source_backup_and_payload_are_verified_and_never_overwritten(self):
        fixture(self.source, [('Ноябрь 2026', 'visible', monthly_rows())])
        out = self.directory / 'private'
        payload, path, backup = create_snapshot(self.source, out)
        self.assertEqual(checksum(backup), checksum(self.source))
        self.assertEqual(payload['source']['sha256'], checksum(self.source))
        original = path.read_bytes()
        self.assertEqual(create_snapshot(self.source, out)[0], payload)
        self.assertEqual(path.read_bytes(), original)
        path.chmod(0o666)
        path.write_text('{}', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'changed'):
            create_snapshot(self.source, out)

    def test_repository_output_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'outside'):
            ensure_private_directory(ROOT / 'artifacts.owner-only.local' / 'ledger')

    def test_orders_retains_first_row_extra_columns_notes_and_raw_google_cell_data(self):
        date_cell = {'userEnteredValue': {'numberValue': 46334}, 'effectiveValue': {'numberValue': 46334},
                     'effectiveFormat': {'numberFormat': {'type': 'DATE', 'pattern': 'dd/mm/yyyy'}},
                     'formattedValue': '08/11/2026'}
        weekday = {'userEnteredValue': {'formulaValue': '=TEXT(A1,"ddd")'},
                   'effectiveValue': {'stringValue': 'Sun'}, 'formattedValue': 'Sun'}
        detail = dict(entered_text('Synthetic work'), note='Private note\nSecond line',
                      textFormatRuns=[{'startIndex': 0, 'format': {'bold': True}}],
                      dataValidation={'condition': {'type': 'ONE_OF_LIST', 'values': [{'userEnteredValue': 'Synthetic work'}]}})
        checkbox = {'userEnteredValue': {'boolValue': False}, 'effectiveValue': {'boolValue': False},
                    'formattedValue': 'FALSE', 'dataValidation': {'condition': {'type': 'BOOLEAN'}}}
        values = [date_cell, weekday, entered_text('Synthetic manager'), {}, {}, {}, detail,
                  {}, checkbox, {}, entered_text('Extra source value')]
        source = self.google_source([{'rowData': [{'values': values}], 'rowMetadata': [{'pixelSize': 42}]},
                                     {'startRow': 2, 'startColumn': 27,
                                      'rowData': [{'values': [{'note': 'Blank cell note'}]}]}], wrapped=True)
        payload = build_payload(source, profile='orders')
        sheet, = payload['sheets']
        first, third = sheet['rows']
        self.assertEqual((first['source_row'], first['section'], third['source_row']), (1, 'orders', 3))
        self.assertEqual(sheet['metadata']['sections'][0]['header_row'], None)
        self.assertEqual(sheet['metadata']['headers'][-1], {'column': 'AB', 'label': 'Столбец AB'})
        self.assertEqual(first['cells']['A']['value'], '2026-11-08')
        self.assertEqual(first['cells']['A']['type'], 'date')
        self.assertEqual(first['cells']['B']['formula'], '=TEXT(A1,"ddd")')
        self.assertEqual(first['cells']['B']['cached'], 'Sun')
        self.assertEqual(payload['metadata']['counts']['formula_cells'], 1)
        self.assertIs(first['cells']['I']['value'], False)
        self.assertEqual(first['cells']['K']['value'], 'Extra source value')
        self.assertEqual(first['metadata']['cell_sources']['G']['raw'], detail)
        self.assertEqual(first['metadata']['cell_sources']['G']['note'], 'Private note\nSecond line')
        self.assertIsNone(third['cells']['AB']['value'])
        self.assertEqual(third['metadata']['cell_sources']['AB']['note'], 'Blank cell note')
        layout = json.loads(gzip.decompress(base64.b64decode(sheet['metadata']['layout']['data'])))
        self.assertEqual(layout['ranges'][0]['rowMetadata'], [{'pixelSize': 42}])

    def test_orders_separates_headers_and_templates_but_keeps_ambiguous_business_rows(self):
        header = [entered_text(value) for value in ('Custom date', 'Day', 'Менеджер', 'Автомобиль', 'VIN')]
        unchecked, checked = ({'userEnteredValue': {'boolValue': value}} for value in (False, True))
        weekday = {'userEnteredValue': {'formulaValue': '=TEXT($A2,"ddd")'}}
        source = self.google_source([{'rowData': [{'values': values} for values in (
            header,
            [{}] + [weekday] + [{}] * 6 + [unchecked],
            [{}] * 8 + [unchecked, {'note': 'Call before collection'}],
            [{}] * 8 + [checked],
            [{}, {'userEnteredValue': {'formulaValue': '=SUM(A1:A4)'}}],
            [{}] * 8 + [unchecked],
        )]}])
        sheet = build_payload(source, profile='orders')['sheets'][0]
        self.assertEqual([row['section'] for row in sheet['rows']],
                         ['source_headers', 'template', 'orders', 'orders', 'orders', 'template'])
        self.assertEqual(sheet['metadata']['headers'][0]['label'], 'Custom date')
        self.assertEqual([section['id'] for section in sheet['metadata']['sections']],
                         ['orders', 'source_headers', 'template'])
        self.assertEqual(sheet['rows'][2]['metadata']['cell_sources']['J']['note'], 'Call before collection')
        self.assertTrue(sheet['rows'][3]['cells']['I']['value'])

    def test_settlement_separates_blank_formula_templates_but_keeps_extra_business_data(self):
        def calculated(formula, result):
            return {'userEnteredValue': {'formulaValue': formula}, 'effectiveValue': {'numberValue': result}}

        source = self.google_source([{'rowData': [{'values': values} for values in (
            [{}] * 20 + [calculated('=B1-SUM(F1:T1)', 0)],
            [{}] * 20 + [calculated('=SUM(T1:T1)', 0)],
            [{}] * 20 + [calculated('=B3-T3', 0), {}, entered_text('Synthetic act')],
            [{}] * 20 + [dict(calculated('=B4-T4', 0), note='Review source')],
            [{}] * 20 + [calculated('=B5-T5', 120)],
            [{}] * 5 + [calculated('=B6-T6', 0)],
            [{}] * 24 + [calculated('=B7-T7', 0)],
            [{}] * 20 + [calculated('=B8-T8', 0)],
        )]}])
        sheet = build_payload(source, profile='settlement')['sheets'][0]
        self.assertEqual([row['section'] for row in sheet['rows']],
                         ['template'] + ['settlement'] * 7)
        self.assertEqual(sheet['rows'][0]['cells']['U']['formula'], '=B1-SUM(F1:T1)')

    def test_settlement_uses_exact_source_headers_and_retains_numeric_act_display(self):
        header = [entered_text(label) if label else {} for label in (
            'Дата', 'Цена', 'Название', '', '', '', '', '  Synthetic person  ',
        )] + [{}] * 14 + [entered_text('№ счёта'), {}, {}, entered_text('Source Z')]
        act = {'userEnteredValue': {'numberValue': 514}, 'effectiveValue': {'numberValue': 514},
               'userEnteredFormat': {'numberFormat': {'type': 'NUMBER', 'pattern': '0"/11"'}},
               'formattedValue': '514/11'}
        data = {'rowData': [{'values': header}, {'values': [{}, {}, entered_text('Synthetic order')]}]}
        source = self.google_source([data, {'startRow': 1, 'startColumn': 22, 'rowData': [{'values': [act]}]}])
        sheet = build_payload(source, profile='settlement')['sheets'][0]
        self.assertEqual(sheet['kind'], 'settlement')
        self.assertEqual([row['section'] for row in sheet['rows']], ['source_headers', 'settlement'])
        headers = {entry['column']: entry['label'] for entry in sheet['metadata']['headers']}
        self.assertEqual(headers['H'], '  Synthetic person  ')
        self.assertEqual(headers['W'], '№ счёта')
        self.assertEqual(headers['Z'], 'Source Z')
        transaction = sheet['rows'][1]
        self.assertEqual(transaction['cells']['W']['value'], 514)
        self.assertEqual(transaction['cells']['W']['format'], '0"/11"')
        self.assertEqual(transaction['metadata']['cell_sources']['W']['formatted_value'], '514/11')

        data['rowData'].pop(0)
        source = self.google_source([data])
        headerless = build_payload(source, profile='settlement')['sheets'][0]
        self.assertEqual(headerless['rows'][0]['section'], 'settlement')
        self.assertEqual(headerless['rows'][0]['source_row'], 1)
        self.assertEqual(headerless['metadata']['headers'][7]['label'], 'Столбец H')

    def test_profiled_xlsx_retains_notes_and_renders_numeric_act_format(self):
        workbook = Workbook()
        sheet = workbook.active
        sheet['C1'] = 'Synthetic accounting row'
        sheet['C1'].comment = Comment('Existing row note', 'Synthetic author')
        sheet['C3'].comment = Comment('Only note on this coordinate', 'Synthetic author')
        sheet['W1'] = 7
        sheet['W1'].number_format = '000"/11"'
        workbook.save(self.source)
        workbook.close()
        payload = build_payload(self.source, profile='settlement')
        row1, row3 = payload['sheets'][0]['rows']
        self.assertEqual((row1['source_row'], row1['section']), (1, 'settlement'))
        self.assertEqual(row1['metadata']['cell_sources']['C']['note'], 'Existing row note')
        self.assertEqual(row1['cells']['W']['value'], 7)
        self.assertEqual(row1['metadata']['cell_sources']['W']['formatted_value'], '007/11')
        self.assertEqual(row3['source_row'], 3)
        self.assertIsNone(row3['cells']['C']['value'])
        self.assertEqual(row3['metadata']['cell_sources']['C']['note'], 'Only note on this coordinate')

    def test_profile_snapshots_reuse_exact_source_and_recover_missing_manifest(self):
        source = self.google_source([{'rowData': [{'values': [entered_text('Synthetic row')]}]}])
        out = self.directory / 'private'
        orders = create_snapshot(source, out, profile='orders')
        settlement = create_snapshot(source, out, profile='settlement')
        self.assertEqual(orders[2], settlement[2])
        self.assertEqual(orders[2].read_bytes(), source.read_bytes())
        self.assertNotEqual(orders[1], settlement[1])
        manifest = out / 'orders.snapshot-manifest.private.json'
        manifest.chmod(0o600)
        manifest.unlink()
        self.assertEqual(create_snapshot(source, out, profile='orders'), orders)
        self.assertTrue(manifest.is_file())

    def test_profiles_reject_multiple_sheets_and_google_requires_profile(self):
        source = self.google_source([])
        with self.assertRaisesRegex(ValueError, 'explicit'):
            build_payload(source)
        response = google_response([])
        response['sheets'] *= 2
        source.write_text(json.dumps(response))
        with self.assertRaisesRegex(ValueError, 'one source sheet'):
            build_payload(source, profile='orders')
        fixture(self.source, [('First', 'visible', []), ('Second', 'visible', [])])
        with self.assertRaisesRegex(ValueError, 'one source sheet'):
            build_payload(self.source, profile='settlement')


if __name__ == '__main__':
    unittest.main()
