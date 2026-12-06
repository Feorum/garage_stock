/* Private standalone Owner project for the configured operational workbook.
 * ALFORT writes require a separate Owner opt-in and exclusive window. */
function install() {
  var config = readerConfig_();
  var snapshot = readerSnapshotData_(config);
  if (!readerIsAlfort_(config)) feedbackPrepare_(config, snapshot);
  if (config.alfortWrite && !(snapshot.complete && alfortOwner_(config)
      && (config.alfortAutomatic || alfortWindow_(config, snapshot)))) {
    throw new Error('ALFORT feedback requires the confirmed workbook owner and whole-tab protection.');
  }
  syncManagerOrders();
  var previous = ScriptApp.getProjectTriggers().filter(function(trigger) {
    return trigger.getHandlerFunction() === 'syncManagerOrders';
  });
  ScriptApp.newTrigger('syncManagerOrders').timeBased().everyMinutes(1).create();
  previous.forEach(function(trigger) { ScriptApp.deleteTrigger(trigger); });
  return { installed: true, note: readerIsAlfort_(config)
    ? (config.alfortWrite ? 'ALFORT feedback has an authorized write window.' : 'ALFORT is connected read-only.')
    : 'The working copy and completion feedback have been checked.' };
}

function syncManagerOrders() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    var config = readerConfig_();
    var journal = config.alfortAutomatic ? alfortReadJournal_(config) : null;
    if (journal && journal.active) alfortRecoverWindow_(config, journal);
    var alfort = readerIsAlfort_(config), snapshot = readerSnapshotData_(config);
    var complete = alfort && snapshot.complete;
    var writeWindow = Boolean(complete && config.alfortWrite && (config.alfortAutomatic || alfortWindow_(config, snapshot)) && alfortOwner_(config));
    var pending = writeWindow && journal ? alfortPendingRows_(config, journal, snapshot) : null;
    var protocol = alfort ? (writeWindow ? alfortWriteProtocol_(config) : complete ? 'alfort_complete_v1' : 'alfort_v1') : 'feedback_v1';
    var payload = { spreadsheet_id: config.spreadsheetId, sheet_gid: config.sheetGid,
      csv: snapshot.csv, protocol: protocol };
    if (alfort) {
      payload.cell_notes = snapshot.cellNotes;
      payload.notes_read_at = snapshot.notesReadAt;
      if (complete) {
        payload.date_displays = snapshot.dateDisplays;
        payload.grid_rows = snapshot.sheet.gridProperties.rowCount;
        payload.csv_rows = snapshot.values.length;
      }
      if (writeWindow) payload.blocked_rows = Array.from(new Set(alfortBlockedRows_(snapshot)
        .concat(pending ? pending.blocked : []))).sort(function(left, right) { return left - right; });
    }
    var response = readerPost_(config, payload);
    if (response.getResponseCode() !== 200) throw new Error('READ_NOT_CONFIRMED');
    var result = JSON.parse(response.getContentText());
    if (['checked', 'busy'].indexOf(result.status) < 0) throw new Error('READ_NOT_CONFIRMED');
    if (alfort) {
      if (writeWindow && result.status === 'checked') return journal
        ? alfortApplyAutomatic_(config, journal, snapshot, result, pending)
        : alfortApply_(config, snapshot, result);
      if (result.status === 'checked' && (result.protocol !== protocol || result.mode !== 'read_only'
          || result.diagnostic !== 'ALFORT_READ_ONLY' || 'feedback' in result || 'vehicle_choices' in result || 'alfort_commands' in result)) {
        throw new Error('ALFORT_READ_ONLY');
      }
      return { status: result.status, mode: 'read_only', diagnostic: 'ALFORT_READ_ONLY', updated: 0, deferred: 0 };
    }
    var feedback = result.status === 'checked' ? feedbackApply_(config, result) : { updated: 0, deferred: 0 };
    if (result.status === 'checked' && result.vehicle_choices) {
      updateVehicleDropdown_(config, result.vehicle_choices);
    }
    return { status: result.status, updated: feedback.updated, deferred: feedback.deferred };
  } catch (error) {
    // No source content, credentials or raw server errors enter execution logs.
    if (error && error.message === 'ALFORT_SHEET_FORMAT_CHANGED') {
      throw new Error('ALFORT must use the configured Оклейка tab and its two-row A:L layout.');
    }
    if (error && error.message === 'ALFORT_READ_ONLY') {
      throw new Error('ALFORT requires a read-only acknowledgement from the Owner application.');
    }
    if (error && error.message === 'ALFORT_WINDOW_RECOVERY') {
      throw new Error('ALFORT temporary protection recovery is pending. The next trigger rechecks the sheet.');
    }
    throw new Error('The spreadsheet sync could not be confirmed. Check the Owner connection and Google authorization; the next trigger retries.');
  } finally { lock.releaseLock(); }
}

function readerPost_(config, payload) {
  return UrlFetchApp.fetch(config.apiUrl, {
    method: 'post', contentType: 'application/json', followRedirects: false,
    muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + config.sourceId + '.' + config.secret },
    payload: JSON.stringify(payload)
  });
}

function updateVehicleDropdown_(config, choices) {
  if (readerIsAlfort_(config)) throw new Error('ALFORT_READ_ONLY');
  if (!Array.isArray(choices) || !choices.length || choices.length > 200
      || !choices.every(function(label) { return typeof label === 'string' && /^(GEELY|BELGEE) [^\r\n]{1,70}$/.test(label); })) {
    throw new Error('INVALID_VEHICLE_CATALOGUE');
  }
  var properties = PropertiesService.getScriptProperties();
  var signature = JSON.stringify([config.spreadsheetId, config.sheetGid, choices]);
  if (properties.getProperty('APPLIED_VEHICLE_CHOICES') === signature) return;
  assertLegacyFeedbackSheet_(config, readerSnapshotData_(config));
  // Only the validation rule changes. Existing D values, including older labels, remain available.
  feedbackGoogle_(config, ':batchUpdate', { requests: [{ setDataValidation: {
    range: { sheetId: Number(config.sheetGid), startRowIndex: 1, startColumnIndex: 3, endColumnIndex: 4 },
    rule: { condition: { type: 'ONE_OF_LIST', values: choices.map(function(label) {
      return { userEnteredValue: label };
    }) }, strict: false, showCustomUi: true }
  } }] });
  properties.setProperty('APPLIED_VEHICLE_CHOICES', signature);
}

function readerConfig_() {
  var properties = PropertiesService.getScriptProperties();
  var config = {
    spreadsheetId: String(properties.getProperty('SPREADSHEET_ID') || '').trim(),
    sheetGid: String(properties.getProperty('SHEET_GID') || '').trim(),
    sourceId: String(properties.getProperty('INTEGRATION_ID') || '').trim(),
    secret: String(properties.getProperty('INTEGRATION_SECRET') || '').trim(),
    apiUrl: String(properties.getProperty('API_URL') || '').trim(),
    alfortOwner: String(properties.getProperty('ALFORT_OWNER_EMAIL') || '').trim().toLowerCase(),
    alfortWrite: false,
    alfortAutomatic: false,
    alfortProgress: false
  };
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(config.spreadsheetId) || !/^\d{1,20}$/.test(config.sheetGid)
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(config.sourceId)
      || !/^[A-Za-z0-9_-]{32,256}$/.test(config.secret)
      || !/^https:\/\/[a-z0-9-]+\.supabase\.co\/functions\/v1\/pull-manager-sheets\/source$/.test(config.apiUrl)) {
    throw new Error('Complete the private reader settings from the Owner application.');
  }
  var mode = properties.getProperty('ALFORT_WRITE_MODE');
  var windowBook = readerIsAlfort_(config) && properties.getProperty('ALFORT_WINDOW_BOOK_ID') === config.spreadsheetId;
  config.alfortProgress = windowBook && mode === 'PROGRESS_WINDOW_V1';
  config.alfortAutomatic = config.alfortProgress || (windowBook && mode === 'I_AND_L_WINDOW_V1');
  config.alfortWrite = config.alfortAutomatic || (readerIsAlfort_(config) && mode === 'I_AND_L_V1');
  return config;
}

function readerIsAlfort_(config) {
  return /^0*1349432906$/.test(String(config.sheetGid));
}

function readerHeaders_(values, expected) {
  return values && expected.every(function(label, index) {
    return String(values[index] || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ') === label.toLowerCase();
  });
}

function legacyHeader_() {
  return ['Столбец 1', 'День', 'Менеджер', 'Автомобиль', 'VIN', 'Цвет', 'Оклейка', 'Тонировка', 'Готовность', 'Примечание'];
}

function assertLegacyFeedbackSheet_(config, snapshot) {
  if (readerIsAlfort_(config)) throw new Error('ALFORT_READ_ONLY');
  if (snapshot.columns !== 10 || !readerHeaders_(snapshot.values[0], legacyHeader_())) {
    throw new Error('FEEDBACK_NOT_CONFIRMED');
  }
}

function readerSnapshotData_(config) {
  // REST preserves displayed inputs and native checkbox values without loading
  // any other sheet. Feedback uses the same bounded snapshot for verification.
  var workbook = readerGoogleRead_(config, {
    fields: 'sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))'
  });
  var matches = (workbook.sheets || []).filter(function(sheet) { return String(sheet.properties.sheetId) === config.sheetGid; });
  if (matches.length !== 1) throw new Error('The configured copy tab is unavailable.');
  var sheet = matches[0].properties, grid = sheet.gridProperties || {}, alfort = readerIsAlfort_(config);
  if (alfort && sheet.title !== 'Оклейка') throw new Error('ALFORT_SHEET_FORMAT_CHANGED');
  // Bound the complete allocated grid before reading it. Rejecting oversized
  // grids prevents silently ignoring content outside the supported rectangle.
  if (!Number.isInteger(grid.rowCount) || grid.rowCount < 1 || grid.rowCount > 5000
      || !Number.isInteger(grid.columnCount) || grid.columnCount < 1 || grid.columnCount > 26) {
    throw new Error('The operational copy must have at most 5000 allocated rows and 26 allocated columns.');
  }
  var range = "'" + sheet.title.replace(/'/g, "''") + "'!A1:"
    + String.fromCharCode(64 + grid.columnCount) + grid.rowCount;
  // One grid read keeps notes aligned with the CSV even when rows are sorted.
  var notesReadAt = alfort ? new Date().toISOString() : null;
  var properties = alfort ? 'sheetId,title,gridProperties(rowCount,columnCount)' : 'sheetId';
  var writeFields = config.alfortWrite
    ? ',merges,protectedRanges(protectedRangeId,range,namedRangeId,tableId,description,warningOnly,editors,requestingUserCanEdit,unprotectedRanges)' : '';
  var snapshot = readerGoogleRead_(config, {
    ranges: range,
    fields: 'sheets(properties(' + properties + ')' + writeFields + ',data(startRow,startColumn,rowData(values(formattedValue,effectiveValue,userEnteredValue'
      + (alfort ? ',note,effectiveFormat(numberFormat)' : '')
      + (config.alfortWrite ? ',dataValidation,textFormatRuns,chipRuns,hyperlink' : '') + '))))'
  });
  var selected = (snapshot.sheets || []).filter(function(item) { return String(item.properties.sheetId) === config.sheetGid; });
  if (selected.length !== 1) throw new Error('The configured copy tab is unavailable.');
  if (alfort && (selected[0].properties.title !== sheet.title || !selected[0].properties.gridProperties
      || selected[0].properties.gridProperties.rowCount !== grid.rowCount
      || selected[0].properties.gridProperties.columnCount !== grid.columnCount)) {
    throw new Error('ALFORT_SHEET_FORMAT_CHANGED');
  }
  var blocks = selected[0].data || [];
  if (blocks.length > 1 || (blocks[0] && (blocks[0].startRow || blocks[0].startColumn))) {
    throw new Error('The configured copy tab could not be read.');
  }
  var data = blocks.length ? blocks[0].rowData || [] : [], rows = 0, columns = alfort ? 12 : 10;
  var cellNotes = [], dateDisplays = [], identityError = false;
  if (data.length > grid.rowCount) throw new Error('The operational copy has an unsupported size.');
  data.forEach(function(row, rowIndex) {
    var cells = row.values || [];
    if (cells.length > grid.columnCount) throw new Error('The operational copy has an unsupported size.');
    if (alfort && rowIndex >= 2) {
      identityError = identityError || [0, 4].some(function(column) {
        var identity = cells[column] || {};
        return Boolean((identity.effectiveValue || {}).errorValue)
          || /^#(?:REF!|N\/A|VALUE!|ERROR!|NAME\?|DIV\/0!|NUM!|NULL!)/i.test(String(identity.formattedValue || '').trim());
      });
      var wrappingNote = readerCellNote_(cells[6]), tintNote = readerCellNote_(cells[7]);
      if (wrappingNote || tintNote) {
        cellNotes.push([rowIndex + 1, wrappingNote, tintNote]);
        rows = Math.max(rows, rowIndex + 1);
      }
    }
    cells.forEach(function(cell, columnIndex) {
      // A literal space beyond L is padding. Hidden values and formulas
      // must still count toward the occupied extent.
      if (alfort && columnIndex >= 12 && !String(cell.formattedValue || '').trim()
          && [cell.userEnteredValue, cell.effectiveValue].every(function(value) {
            return !value || !Object.keys(value).length ||
              (typeof value.stringValue === 'string' && !value.stringValue.trim());
          })) return;
      // Keep the used extent of empty-result formulas, hidden display values,
      // and unchecked FALSE cells; formatting alone does not extend the CSV.
      if (Object.keys(cell.userEnteredValue || {}).length || Object.keys(cell.effectiveValue || {}).length
          || (typeof cell.formattedValue === 'string' && cell.formattedValue !== '')) {
        rows = Math.max(rows, rowIndex + 1); columns = Math.max(columns, columnIndex + 1);
      }
    });
  });
  if (rows < 1) throw new Error('The operational copy has an unsupported size.');
  var values = [];
  for (var rowIndex = 0; rowIndex < rows; rowIndex++) {
    var cells = data[rowIndex] && data[rowIndex].values || [], valuesRow = [];
    for (var columnIndex = 0; columnIndex < columns; columnIndex++) {
      var cell = cells[columnIndex] || {}, value = cell.formattedValue || '';
      // Native checkbox booleans are locale-independent. Other columns retain
      // their displayed values, including text dates and weekday errors.
      if (rowIndex >= (alfort ? 2 : 1) && columnIndex === 8 && typeof (cell.effectiveValue || {}).boolValue === 'boolean') {
        value = cell.effectiveValue.boolValue ? 'TRUE' : 'FALSE';
      }
      if (alfort && rowIndex >= 2 && columnIndex === 0) {
        var nativeDate = readerNativeDate_(cell);
        if (nativeDate && nativeDate !== value) {
          dateDisplays.push([rowIndex + 1, value]);
          value = nativeDate;
        }
      }
      valuesRow.push(value);
    }
    values.push(valuesRow);
  }
  if (alfort) {
    var labels = legacyHeader_().slice(0, 9).concat(['Место', 'Дата выдачи авто', 'Примечание']);
    var columnsRow = labels.map(function(_, index) { return 'Столбец ' + (index + 1); });
    if (columns !== 12 || !readerHeaders_(values[0], columnsRow) || !readerHeaders_(values[1], labels)) {
      throw new Error('ALFORT_SHEET_FORMAT_CHANGED');
    }
  }
  if (identityError) {
    // Ordinary intake can still see the source. It must not infer that a VIN
    // disappeared from a complete observation when A/E returned an error.
    dateDisplays.forEach(function(entry) { values[entry[0] - 1][0] = entry[1]; });
  }
  var csv = values.map(function(row) {
    return row.map(function(value) {
      var text = String(value);
      return /[,"\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    }).join(',');
  }).join('\r\n');
  return { csv: csv, values: values, sheet: sheet, columns: columns,
    cellNotes: cellNotes, notesReadAt: notesReadAt, dateDisplays: dateDisplays, complete: !identityError,
    data: data, protections: selected[0].protectedRanges || [], merges: selected[0].merges || [] };
}

function readerNativeDate_(cell) {
  var format = cell.effectiveFormat && cell.effectiveFormat.numberFormat;
  var serial = (cell.effectiveValue || {}).numberValue;
  if (!format || format.type !== 'DATE' || !Number.isFinite(serial)) return null;
  var date = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1000 || date.getUTCFullYear() > 9999) return null;
  return date.toISOString().slice(0, 10);
}

function readerCellNote_(cell) {
  if (!cell || typeof cell.note === 'undefined') return '';
  if (typeof cell.note !== 'string') throw new Error('ALFORT_SHEET_FORMAT_CHANGED');
  return cell.note;
}

function readerGoogleRead_(config, parameters) {
  try {
    var query = Object.keys(parameters).map(function(key) {
      return encodeURIComponent(key) + '=' + encodeURIComponent(parameters[key]);
    }).join('&');
    var response = UrlFetchApp.fetch('https://sheets.googleapis.com/v4/spreadsheets/'
      + encodeURIComponent(config.spreadsheetId) + '?' + query, {
      method: 'get', followRedirects: false, muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }
    });
    if (response.getResponseCode() !== 200) throw new Error('READ_NOT_CONFIRMED');
    return JSON.parse(response.getContentText());
  } catch (_) {
    // This also protects install(), which runs before a trigger is created.
    throw new Error('The configured copy could not be read. Check Google authorization and the Sheets API service.');
  }
}
