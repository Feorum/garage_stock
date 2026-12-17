"""Read a private Google Sheets CellData snapshot with no network access."""

from collections import Counter, defaultdict
from datetime import datetime, timedelta
import json
import re

from openpyxl.utils.cell import get_column_letter

from ledger_xlsx import packed


GOOGLE_EPOCH = datetime(1899, 12, 30)
VALUE_TYPES = {'numberValue': 'number', 'stringValue': 'string', 'boolValue': 'boolean'}


def spreadsheet_response(snapshot):
    if isinstance(snapshot, dict) and isinstance(snapshot.get('structuredContent'), dict):
        snapshot = snapshot['structuredContent']
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get('sheets'), list):
        raise ValueError('Expected a Google Sheets CellData response with a sheets array.')
    if len(snapshot['sheets']) != 1:
        raise ValueError('A ledger profile requires one source sheet.')
    return snapshot


def cell_value(value, formatted, number_format):
    for property, kind in VALUE_TYPES.items():
        if property in value:
            scalar = value[property]
            if kind == 'number' and number_format.get('type') in ('DATE', 'TIME', 'DATE_TIME'):
                try:
                    moment = GOOGLE_EPOCH + timedelta(days=scalar)
                    if number_format['type'] == 'DATE':
                        return moment.date().isoformat(), 'date'
                    if number_format['type'] == 'TIME':
                        return moment.time().isoformat(), 'string'
                    return moment.isoformat(), 'string'
                except (OverflowError, ValueError):
                    pass
            if kind == 'number' and abs(scalar) > 10**15:
                return str(scalar), 'string'
            return scalar, kind
    if 'errorValue' in value:
        return formatted or value['errorValue'].get('type') or '#ERROR!', 'error'
    return None, 'string'


def read_cell(raw):
    entered = raw.get('userEnteredValue', {})
    formula = entered.get('formulaValue')
    effective = raw.get('effectiveValue', entered if formula is None else {})
    number_format = (raw.get('effectiveFormat', {}).get('numberFormat')
                     or raw.get('userEnteredFormat', {}).get('numberFormat') or {})
    formatted = raw.get('formattedValue')
    value, kind = cell_value(effective, formatted, number_format)
    if value is None and formula is None and formatted is not None:
        value = formatted
    source = {'raw': raw}
    if 'note' in raw:
        source['note'] = raw['note']
    if 'formattedValue' in raw:
        source['formatted_value'] = formatted
    return ({'value': value, 'type': kind, 'formula': formula,
             'cached': value if formula is not None else None,
             'format': number_format.get('pattern', 'General')}, source)


def collect_cells(grid_data):
    cells = defaultdict(dict)
    for grid in grid_data:
        first_row, first_column = grid.get('startRow', 0), grid.get('startColumn', 0)
        for row, source_row in enumerate(grid.get('rowData', []), first_row + 1):
            for column, raw in enumerate(source_row.get('values', []), first_column + 1):
                if not raw:
                    continue
                destination = cells[row].setdefault(column, {})
                if any(k in destination and destination[k] != value for k, value in raw.items()):
                    raise ValueError(f'Overlapping Google Sheets ranges disagree at {get_column_letter(column)}{row}.')
                destination.update(raw)
    return cells


def has_content(raw):
    return ('note' in raw or raw.get('formattedValue') not in (None, '')
            or any(raw.get(field) for field in ('userEnteredValue', 'effectiveValue', 'hyperlink', 'textFormatRuns')))


def read_google_snapshot(data):
    workbook = spreadsheet_response(json.loads(data))
    source = workbook['sheets'][0]
    properties = source.get('properties', {})
    name = properties.get('title')
    if not isinstance(name, str) or not name:
        raise ValueError('The Google Sheets snapshot needs the source sheet title.')
    grid_data = source.get('data', [])
    rows, warnings = [], []
    function_counts = Counter()
    for row_num, source_row in sorted(collect_cells(grid_data).items()):
        cells, cell_sources = {}, {}
        for index, raw in sorted(source_row.items()):
            if not has_content(raw):
                continue
            column = get_column_letter(index)
            cell, cell_source = read_cell(raw)
            cells[column], cell_sources[column] = cell, cell_source
            if cell['formula']:
                function_counts.update(re.findall(r'([A-Z][A-Z0-9._]*)\s*\(', cell['formula'].upper()))
            if cell['type'] == 'error':
                warnings.append({'code': 'source_cached_error', 'cell': f'{column}{row_num}',
                                 'message': str(cell['value'])})
        if cells:
            rows.append({'source_row': row_num, 'section': 'unclassified', 'cells': cells,
                         'metadata': {'cell_sources': cell_sources}})

    layout = {'sheet': {key: value for key, value in source.items() if key != 'data'},
              'ranges': [{key: value for key, value in grid.items() if key != 'rowData'} for grid in grid_data]}
    sheet = {'key': str(properties.get('sheetId', name)), 'name': name, 'index': 0,
             'visibility': 'hidden' if properties.get('hidden') else 'visible', 'kind': 'unclassified',
             'metadata': {'layout': packed(layout), 'warnings': warnings}, 'rows': rows}
    metadata = {'google_sheets': {key: value for key, value in workbook.items() if key != 'sheets'},
                'formula_function_counts': dict(function_counts)}
    return sheet, metadata
