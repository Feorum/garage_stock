/* Completion feedback is restricted to the configured copy and its I/J cells.
 * Source text and OAuth/source credentials never enter logs or other hosts. */
function feedbackGoogle_(config, suffix, body) {
  if (readerIsAlfort_(config)) throw new Error('ALFORT_READ_ONLY');
  var response = UrlFetchApp.fetch('https://sheets.googleapis.com/v4/spreadsheets/'
    + encodeURIComponent(config.spreadsheetId) + suffix, {
    method: 'post', contentType: 'application/json', followRedirects: false,
    muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    payload: JSON.stringify(body)
  });
  if (response.getResponseCode() !== 200) throw new Error('FEEDBACK_NOT_CONFIRMED');
  return JSON.parse(response.getContentText());
}

function feedbackPrepare_(config, snapshot) {
  if (readerIsAlfort_(config)) throw new Error('ALFORT_READ_ONLY');
  assertLegacyFeedbackSheet_(config, snapshot || readerSnapshotData_(config));
  var workbook = readerGoogleRead_(config, {
    fields: 'sheets(properties(sheetId),protectedRanges(protectedRangeId,description,range,warningOnly,editors))'
  });
  var sheets = (workbook.sheets || []).filter(function(sheet) { return String(sheet.properties.sheetId) === config.sheetGid; });
  if (sheets.length !== 1) throw new Error('FEEDBACK_NOT_CONFIRMED');
  var description = 'Garage completion output: put Manager comments in column G';
  var protections = (sheets[0].protectedRanges || []).filter(function(item) { return item.description === description; });
  if (protections.length > 1) throw new Error('FEEDBACK_NOT_CONFIRMED');
  var protection = { range: { sheetId: Number(config.sheetGid), startRowIndex: 1,
    startColumnIndex: 9, endColumnIndex: 10 }, description: description,
    warningOnly: false, editors: { users: [], groups: [], domainUsersCanEdit: false } };
  var request;
  if (protections.length) {
    protection.protectedRangeId = protections[0].protectedRangeId;
    request = { updateProtectedRange: { protectedRange: protection, fields: 'range,description,warningOnly,editors' } };
  } else request = { addProtectedRange: { protectedRange: protection } };
  feedbackGoogle_(config, ':batchUpdate', { requests: [request] });
}

function feedbackValues_(cells) {
  return Array.from({ length: 10 }, function(_, index) {
    var cell = cells[index] || {};
    if (index === 8 && typeof (cell.effectiveValue || {}).boolValue === 'boolean') {
      return cell.effectiveValue.boolValue ? 'TRUE' : 'FALSE';
    }
    return String(cell.formattedValue || '');
  });
}

function feedbackHash_(values) {
  var row = Array.from({ length: 10 }, function(_, index) { return String(values[index] || ''); });
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, JSON.stringify(row), Utilities.Charset.UTF_8)
    .map(function(value) { return ('0' + (value & 255).toString(16)).slice(-2); }).join('');
}

function feedbackBaseNotes_(notes, known) {
  var outputs = known.slice().sort(function(left, right) { return right.block.length - left.block.length; });
  for (var index = 0; index < outputs.length; index++) {
    var block = outputs[index].block;
    if (notes === block) return '';
    if (notes.endsWith('\n\n' + block)) return notes.slice(0, -block.length - 2);
  }
  return notes;
}

function feedbackValid_(item) {
  return item && /^[0-9a-f-]{36}$/i.test(item.order_id) && /^G-\d{6,}$/.test(item.order_number)
    && Number.isInteger(item.row_number) && item.row_number > 1 && item.row_number <= 5000
    && typeof item.complete === 'boolean' && /^[0-9a-f]{64}$/.test(item.observation_hash)
    && typeof item.source_key === 'string' && item.source_key.length <= 200
    && Array.isArray(item.source_keys) && item.source_keys.includes(item.source_key)
    && typeof item.block === 'string' && item.block.length <= 20000
    && item.block.startsWith('[Garage ' + item.order_number + ']\n') && item.block.endsWith('\n[/Garage]')
    && Array.isArray(item.known_outputs) && item.known_outputs.length <= 1000
    && item.known_outputs.every(function(output) {
      return output && typeof output.complete === 'boolean' && typeof output.block === 'string'
        && output.block.startsWith('[Garage ' + item.order_number + ']\n') && output.block.endsWith('\n[/Garage]');
    });
}

function feedbackBinding_(config, item, rowIndex) {
  var lookup = { metadataKey: 'garage_feedback_' + config.sourceId, metadataValue: item.order_id,
    visibility: 'DOCUMENT', locationType: 'ROW' };
  var search = feedbackGoogle_(config, '/developerMetadata:search', { dataFilters: [{ developerMetadataLookup: lookup }] });
  var matches = search.matchedDeveloperMetadata || [];
  if (matches.length > 1) return null;
  if (matches.length === 1) {
    var previous = matches[0].developerMetadata;
    var previousRange = previous && previous.location && previous.location.dimensionRange;
    if (!previousRange || previousRange.sheetId !== Number(config.sheetGid)) return null;
    // Sorting cell contents can leave metadata on the old physical row. Rebind
    // only our own anchor, after finding one exact current source observation.
    if (previousRange.startIndex !== rowIndex) {
      var previousValues = feedbackBoundRow_(config, previous.metadataId);
      if (!previousValues || feedbackHash_(previousValues.values) !== item.observation_hash) {
        feedbackGoogle_(config, ':batchUpdate', { requests: [{ deleteDeveloperMetadata: {
          dataFilter: { developerMetadataLookup: { metadataId: previous.metadataId } }
        } }] });
        matches = [];
      }
    }
  }
  if (!matches.length) {
    var created = feedbackGoogle_(config, ':batchUpdate', { requests: [{ createDeveloperMetadata: {
      developerMetadata: { metadataKey: lookup.metadataKey, metadataValue: lookup.metadataValue,
        visibility: 'DOCUMENT', location: { dimensionRange: {
          sheetId: Number(config.sheetGid), dimension: 'ROWS', startIndex: rowIndex, endIndex: rowIndex + 1
        } } }
    } }] });
    var metadata = (created.replies || [])[0];
    metadata = metadata && metadata.createDeveloperMetadata && metadata.createDeveloperMetadata.developerMetadata;
    if (!metadata) return null;
    matches = [{ developerMetadata: metadata }];
  }
  var binding = matches[0].developerMetadata, range = binding && binding.location && binding.location.dimensionRange;
  if (!binding || !Number.isInteger(binding.metadataId) || !range || range.sheetId !== Number(config.sheetGid)
      || range.dimension !== 'ROWS' || range.startIndex < 1 || range.endIndex !== range.startIndex + 1) return null;
  return binding.metadataId;
}

function feedbackBoundRow_(config, metadataId) {
  var result = feedbackGoogle_(config, ':getByDataFilter?fields=sheets(properties(sheetId),data(startRow,startColumn,rowData(values(formattedValue,effectiveValue,userEnteredValue))))', {
    dataFilters: [{ developerMetadataLookup: { metadataId: metadataId } }], includeGridData: true
  });
  var sheets = result.sheets || [];
  if (sheets.length !== 1 || String(sheets[0].properties.sheetId) !== config.sheetGid) return null;
  var blocks = sheets[0].data || [], rows = blocks.length === 1 ? blocks[0].rowData || [] : [];
  if (rows.length !== 1 || (blocks[0].startColumn || 0) !== 0 || (blocks[0].startRow || 0) < 1) return null;
  var cells = rows[0].values || [];
  if ((cells[8] && cells[8].userEnteredValue || {}).formulaValue
      || (cells[9] && cells[9].userEnteredValue || {}).formulaValue) return null;
  return { values: feedbackValues_(cells), rowIndex: blocks[0].startRow };
}

function feedbackApply_(config, result) {
  if (readerIsAlfort_(config)) throw new Error('ALFORT_READ_ONLY');
  if (result.protocol !== 'feedback_v1' || !Array.isArray(result.feedback) || result.feedback.length > 5000
      || !result.feedback.every(feedbackValid_)) throw new Error('FEEDBACK_NOT_CONFIRMED');
  if (!result.feedback.length) return { updated: 0, deferred: 0 };
  var snapshot = readerSnapshotData_(config), hashes = {}, orderIds = {}, updated = 0, deferred = 0, attempted = 0;
  assertLegacyFeedbackSheet_(config, snapshot);
  snapshot.values.forEach(function(row, index) {
    if (index === 0) return;
    var hash = feedbackHash_(row);
    if (!hashes[hash]) hashes[hash] = [];
    hashes[hash].push(index);
  });
  result.feedback.forEach(function(item) {
    if (orderIds[item.order_id]) throw new Error('FEEDBACK_NOT_CONFIRMED');
    orderIds[item.order_id] = true;
  });
  result.feedback.forEach(function(item) {
    var matches = hashes[item.observation_hash] || [];
    if (matches.length !== 1) { deferred++; return; }
    var row = snapshot.values[matches[0]], baseline = feedbackBaseNotes_(String(row[9] || ''), item.known_outputs);
    var notes = baseline ? baseline + '\n\n' + item.block : item.block;
    if (String(row[8]) === (item.complete ? 'TRUE' : 'FALSE') && String(row[9] || '') === notes) return;
    if (attempted >= 20 || notes.length > 50000) { deferred++; return; }
    attempted++;
    var metadataId = feedbackBinding_(config, item, matches[0]);
    if (metadataId === null) { deferred++; return; }
    var current = feedbackBoundRow_(config, metadataId);
    if (!current || feedbackHash_(current.values) !== item.observation_hash) { deferred++; return; }
    var values = Array.from({ length: 8 }, function() { return null; }).concat([item.complete, notes]);
    var saved = feedbackGoogle_(config, '/values:batchUpdateByDataFilter', {
      valueInputOption: 'RAW', data: [{ dataFilter: { developerMetadataLookup: { metadataId: metadataId } },
        majorDimension: 'ROWS', values: [values] }]
    });
    if (saved.totalUpdatedRows !== 1 || saved.totalUpdatedSheets !== 1 || saved.totalUpdatedCells !== 2) {
      throw new Error('FEEDBACK_NOT_CONFIRMED');
    }
    var confirmed = feedbackBoundRow_(config, metadataId);
    if (!confirmed || confirmed.values[8] !== (item.complete ? 'TRUE' : 'FALSE') || confirmed.values[9] !== notes) {
      throw new Error('FEEDBACK_NOT_CONFIRMED');
    }
    // Expand only the changed row so existing fixed heights cannot hide results.
    feedbackGoogle_(config, ':batchUpdate', { requests: [{ repeatCell: {
      range: { sheetId: Number(config.sheetGid), startRowIndex: confirmed.rowIndex, endRowIndex: confirmed.rowIndex + 1,
        startColumnIndex: 9, endColumnIndex: 10 }, cell: { userEnteredFormat: { wrapStrategy: 'WRAP' } },
      fields: 'userEnteredFormat.wrapStrategy'
    } }, { autoResizeDimensions: { dimensions: {
      sheetId: Number(config.sheetGid), dimension: 'ROWS', startIndex: confirmed.rowIndex, endIndex: confirmed.rowIndex + 1
    } } }] });
    updated++;
  });
  return { updated: updated, deferred: deferred };
}

// The Apps Script lock only protects this project. A strict whole-tab Google
// protection excludes other editors during both observations and the atomic write.
function alfortWindow_(config, snapshot) {
  if (!config.alfortWrite || !readerIsAlfort_(config) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.alfortOwner)) return null;
  var matches = snapshot.protections.filter(function(item) {
    var editors = item.editors;
    return item.range && Object.keys(item.range).length === 1 && item.range.sheetId === Number(config.sheetGid)
      && !item.warningOnly && !item.namedRangeId && item.requestingUserCanEdit === true
      && !(item.unprotectedRanges || []).length && Number.isInteger(item.protectedRangeId) && item.protectedRangeId > 0
      && editors && !editors.domainUsersCanEdit && !(editors.groups || []).length
      && (editors.users || []).every(function(user) { return user.toLowerCase() === config.alfortOwner; });
  });
  return matches.length === 1 ? matches[0].protectedRangeId : null;
}

function alfortOwner_(config) {
  try {
    if (Session.getEffectiveUser().getEmail().toLowerCase() !== config.alfortOwner) return false;
    var response = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(config.spreadsheetId)
      + '?fields=id,ownedByMe,driveId,owners(emailAddress)', {
      method: 'get', followRedirects: false, muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }
    });
    if (response.getResponseCode() !== 200) return false;
    var file = JSON.parse(response.getContentText());
    return file.id === config.spreadsheetId && file.ownedByMe === true && !file.driveId
      && Array.isArray(file.owners) && file.owners.length === 1
      && file.owners[0].emailAddress.toLowerCase() === config.alfortOwner;
  } catch (_) { return false; }
}

function alfortVisit_(values) {
  var vin = values[4].trim().toUpperCase(), text = values[0].trim();
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) {
    var apparentVin = vin.normalize('NFKC').replace(/[\s\-‐‑‒–—−]/g, '');
    return { vin: /^[A-HJ-NPR-Z0-9]{17}$/.test(apparentVin) ? apparentVin : null, key: null };
  }
  var iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text), dot = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(text);
  if (!iso && !dot) return { vin: vin, key: null };
  var y = Number(iso ? iso[1] : dot[3]), m = Number(iso ? iso[2] : dot[2]), d = Number(iso ? iso[3] : dot[1]);
  var date = new Date(Date.UTC(y, m - 1, d));
  if (y < 1000 || date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    return { vin: vin, key: null };
  }
  return { vin: vin, key: date.toISOString().slice(0, 10) + '|' + vin };
}

function alfortWritable_(snapshot, index) {
  var cells = snapshot.data[index] && snapshot.data[index].values || [];
  var flag = cells[8] || {}, note = cells[11] || {}, rule = (flag.dataValidation || {}).condition || {};
  var entered = note.userEnteredValue || {};
  var merged = snapshot.merges.some(function(range) {
    return index >= (range.startRowIndex || 0) && index < range.endRowIndex
      && [0, 4, 8, 11].some(function(column) {
        return column >= (range.startColumnIndex || 0) && column < range.endColumnIndex;
      });
  });
  return !merged && [0, 4].every(function(column) {
    // Spill cells have an effective value but no literal input. The sheet
    // protection cannot freeze changes caused by a remote formula source.
    var cell = cells[column] || {}, input = cell.userEnteredValue || {}, value = cell.effectiveValue || {};
    if (typeof input.stringValue === 'string') {
      return input.stringValue === value.stringValue && input.stringValue === snapshot.values[index][column];
    }
    return column === 0 && Number.isInteger(input.numberValue) && input.numberValue === value.numberValue
      && readerNativeDate_(cell) === snapshot.values[index][0];
  }) && rule.type === 'BOOLEAN' && !(rule.values || []).length
    && typeof (flag.userEnteredValue || {}).boolValue === 'boolean'
    && flag.userEnteredValue.boolValue === (flag.effectiveValue || {}).boolValue
    && !note.dataValidation && !(note.textFormatRuns || []).length && !(note.chipRuns || []).length && !note.hyperlink
    && (typeof entered.stringValue === 'string'
      ? entered.stringValue === snapshot.values[index][11]
      : Object.keys(entered).length === 0 && snapshot.values[index][11] === '' && !Object.keys(note.effectiveValue || {}).length);
}

function alfortBlockedRows_(snapshot) {
  return snapshot.values.slice(2).flatMap(function(row, offset) {
    var index = offset + 2;
    return alfortVisit_(row).key && !alfortWritable_(snapshot, index) ? [index + 1] : [];
  });
}

function alfortUniqueVisit_(snapshot, key, index) {
  var vin = key.split('|')[1], matching = 0;
  for (var i = 2; i < snapshot.values.length; i++) {
    var visit = alfortVisit_(snapshot.values[i]);
    if (visit.vin !== vin) continue;
    if (!visit.key || (visit.key === key && i !== index)) return false;
    if (visit.key === key) matching++;
  }
  return matching === 1;
}

function alfortBlockValid_(block, number) {
  return typeof block === 'string' && block.length <= 20000 && block.startsWith('[Garage ALFORT ' + number + ']\n')
    && block.endsWith('\n[/Garage ALFORT]');
}

function alfortNextNote_(note, command) {
  var previous = command.previous_block;
  var next;
  if (previous === null) {
    if (/\[\/?Garage ALFORT/.test(note)) return null;
    next = (note ? note + '\n\n' : '') + command.block;
  } else {
    var start = note.indexOf(previous), end = start + previous.length;
    if (start < 0 || (start > 0 && note[start - 1] !== '\n') || (end < note.length && note[end] !== '\n')) return null;
    var prefix = note.slice(0, start), suffix = note.slice(end);
    if (/\[\/?Garage ALFORT/.test(prefix + suffix)) return null;
    next = prefix + command.block + suffix;
  }
  return next.length <= 50000 ? next : null;
}

function alfortApply_(config, initial, result) {
  var window = alfortWindow_(config, initial), commands = result.alfort_commands;
  if (!config.alfortWrite || !window || result.protocol !== 'alfort_roundtrip_v1' || result.mode !== 'read_write'
      || result.diagnostic !== 'ALFORT_WRITE_WINDOW' || 'feedback' in result || 'vehicle_choices' in result
      || !Array.isArray(commands) || commands.length > 20) throw new Error('ALFORT_WRITE_NOT_CONFIRMED');
  var response = { status: result.status, mode: result.mode, updated: 0, deferred: commands.length };
  if (!commands.length || Date.now() - Date.parse(initial.notesReadAt) > 90000) return response;
  var rows = new Set(), keys = new Set();
  commands.forEach(function(command) {
    if (!command || !Number.isInteger(command.row_number) || command.row_number < 3 || command.row_number > 5000
        || !/^\d{4}-\d{2}-\d{2}\|[A-HJ-NPR-Z0-9]{17}$/.test(command.source_key)
        || !/^G-\d{6,}$/.test(command.order_number) || !alfortBlockValid_(command.block, command.order_number)
        || !(command.previous_block === null || alfortBlockValid_(command.previous_block, command.order_number))
        || rows.has(command.row_number) || keys.has(command.source_key)) throw new Error('ALFORT_WRITE_NOT_CONFIRMED');
    rows.add(command.row_number); keys.add(command.source_key);
  });
  var current = readerSnapshotData_(config);
  if (!current.complete || alfortWindow_(config, current) !== window || Date.now() - Date.parse(initial.notesReadAt) > 90000) return response;
  var requests = [];
  commands.forEach(function(command) {
    var index = command.row_number - 1;
    if (!alfortUniqueVisit_(initial, command.source_key, index) || !alfortUniqueVisit_(current, command.source_key, index)
        || !alfortWritable_(initial, index) || !alfortWritable_(current, index)
        || JSON.stringify(initial.data[index]) !== JSON.stringify(current.data[index])) return;
    if (command.previous_block === null && current.values[index][8] === 'TRUE') return;
    var note = alfortNextNote_(current.values[index][11], command);
    if (note === null) return;
    [[8, { boolValue: true }], [11, { stringValue: note }]].forEach(function(write) {
      requests.push({ updateCells: { start: { sheetId: Number(config.sheetGid), rowIndex: index, columnIndex: write[0] },
        rows: [{ values: [{ userEnteredValue: write[1] }] }], fields: 'userEnteredValue' } });
    });
  });
  if (!requests.length) return response;
  var written = UrlFetchApp.fetch('https://sheets.googleapis.com/v4/spreadsheets/'
    + encodeURIComponent(config.spreadsheetId) + ':batchUpdate', {
    method: 'post', contentType: 'application/json', followRedirects: false, muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, payload: JSON.stringify({ requests: requests })
  });
  if (written.getResponseCode() !== 200 || (JSON.parse(written.getContentText()).replies || []).length !== requests.length) {
    throw new Error('ALFORT_WRITE_NOT_CONFIRMED');
  }
  response.updated = requests.length / 2;
  response.deferred -= response.updated;
  return response;
}
