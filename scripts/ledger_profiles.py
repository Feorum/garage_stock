"""Column labels and row boundaries for the two operational source profiles."""

import re

from openpyxl.utils.cell import column_index_from_string, get_column_letter

from ledger_sections import norm


PROFILE_VERSION = 1
ORDERS_COLUMNS = dict(zip('ABCDEFGHIJ', (
    'Дата', 'День недели', 'Менеджер', 'Модель', 'VIN', 'Цвет', 'Оклейка',
    'Тонировка', 'Готовность', 'Примечания',
)))
SETTLEMENT_COLUMNS = {
    'A': 'Дата', 'B': 'Цена', 'C': 'Название', 'D': 'курс', 'E': 'кв/м',
    'F': 'Цена пленки', 'G': 'Мой заработок', 'S': 'Аренда', 'T': 'Расход',
    'U': 'Доход', 'V': 'Плательщик', 'W': '№ счета', 'X': 'нал/нал',
    'Y': 'б/н BYN', 'Z': 'Грасс / б/н',
}
PROFILES = {
    'orders': ('Заказы', ORDERS_COLUMNS),
    'settlement': ('Расчёты', SETTLEMENT_COLUMNS),
}
HEADER_SIGNATURES = {
    'orders': {'C': {'менеджер', 'manager'}, 'D': {'автомобиль', 'модель', 'марка', 'vehicle', 'model'},
               'E': {'vin', 'вин'}},
    'settlement': {'A': {'дата', 'date'}, 'B': {'цена', 'price'}, 'C': {'название', 'description'}},
}
WEEKDAYS = set(('пн вт ср чт пт сб вс понедельник вторник среда четверг пятница суббота воскресенье '
                'mon tue wed thu fri sat sun monday tuesday wednesday thursday friday saturday sunday').split())
CELL_REFERENCE = re.compile(r'(?<![A-Z0-9_.])\$?([A-Z]{1,3})\$?([1-9][0-9]*)(?![A-Z0-9_.(])', re.I)


def source_headers(row, profile):
    if row['source_row'] != 1:
        return {}
    labels = {column: cell['value'] for column, cell in row['cells'].items()
              if not cell['formula'] and cell['type'] == 'string' and norm(cell['value'])}
    if any(norm(labels.get(column)) not in accepted for column, accepted in HEADER_SIGNATURES[profile].items()):
        return {}
    return labels


def weekday_helper(cell, row_number):
    formula, value = cell['formula'], cell['value']
    if not formula:
        return isinstance(value, str) and norm(value).rstrip('.') in WEEKDAYS
    if re.search(r'\b(?:TEXT|WEEKDAY|ТЕКСТ|ДЕНЬНЕД)\s*\(', formula, re.I):
        return ('A', str(row_number)) in CELL_REFERENCE.findall(formula.upper())
    return (formula.upper().replace('$', '') == f'=A{row_number}'
            and re.search(r'd{3,4}', cell['format'], re.I) is not None)


def settlement_template_formula(column, cell, row_number):
    expression = re.sub(r'[\s$]', '', (cell['formula'] or '').upper())
    expected = (f'=B{row_number}-SUM(F{row_number}:T{row_number})' if column == 'U'
                else f'=B{row_number}*5%')
    return cell['value'] in (None, '', 0) and expression == expected


def template_row(row, profile):
    for source in row['metadata']['cell_sources'].values():
        raw = source.get('raw', {})
        if 'note' in source or raw.get('hyperlink') or raw.get('textFormatRuns'):
            return False
    cells = {column: cell for column, cell in row['cells'].items()
             if cell['formula'] or cell['value'] not in (None, '')}
    if not cells:
        return False
    if profile == 'orders':
        checkbox = cells.get('I')
        unchecked = checkbox is None or (not checkbox['formula'] and (
            checkbox['value'] is False or norm(checkbox['value']) in ('false', 'ложь')
        ))
        return (cells.keys() <= {'B', 'I'} and unchecked
                and ('B' not in cells or weekday_helper(cells['B'], row['source_row'])))
    return cells.keys() <= {'S', 'T', 'U'} and all(
        settlement_template_formula(column, cell, row['source_row']) for column, cell in cells.items())


def classify_profile(sheet, profile):
    rows, metadata = sheet['rows'], sheet['metadata']
    label, known_columns = PROFILES[profile]
    source_labels = source_headers(rows[0], profile) if rows else {}
    width = max(map(column_index_from_string, known_columns))
    columns = {get_column_letter(index) for index in range(1, width + 1)}
    columns.update(column for row in rows for column in row['cells'])
    headers = [{'column': column, 'label': source_labels.get(column, known_columns.get(column, f'Столбец {column}'))}
               for column in sorted(columns, key=column_index_from_string)]

    header_row = rows[0]['source_row'] if source_labels else None
    section_rows = {profile: [], 'source_headers': [], 'template': []}
    for row in rows:
        if row['source_row'] == header_row:
            section, role = 'source_headers', 'header'
        elif template_row(row, profile):
            section, role = 'template', 'template'
        else:
            section, role = profile, 'entry'
        row['section'] = section
        row['metadata']['role'] = role
        section_rows[section].append(row['source_row'])

    section_labels = {profile: label, 'source_headers': 'Заголовки', 'template': 'Пустые строки шаблона'}
    sections = [{'id': section, 'kind': section, 'label': section_labels[section],
                 'start_row': numbers[0] if numbers else None, 'end_row': numbers[-1] if numbers else None,
                 'headers': headers, 'header_row': header_row if section != 'template' else None}
                for section, numbers in section_rows.items() if section == profile or numbers]
    sheet['kind'] = profile
    metadata.update({'kind': profile, 'profile': profile, 'headers': headers, 'sections': sections})
