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
  var matches = snapshot.protections.filter(function(item) { return alfortStrictProtection_(config, item); });
  return matches.length === 1 ? matches[0].protectedRangeId : null;
}

function alfortStrictProtection_(config, item) {
  var editors = item.editors;
  return item.range && Object.keys(item.range).length === 1 && item.range.sheetId === Number(config.sheetGid)
    && !item.warningOnly && !item.namedRangeId && !item.tableId && item.requestingUserCanEdit === true
    && !(item.unprotectedRanges || []).length && Number.isInteger(item.protectedRangeId) && item.protectedRangeId > 0
    && editors && !editors.domainUsersCanEdit && !(editors.groups || []).length
    && (editors.users || []).every(function(user) { return user.toLowerCase() === config.alfortOwner; });
}

function alfortOwner_(config) {
  try {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.alfortOwner)
        || Session.getEffectiveUser().getEmail().toLowerCase() !== config.alfortOwner) return false;
    if (config.alfortAutomatic) {
      var owner = SpreadsheetApp.openById(config.spreadsheetId).getOwner();
      return Boolean(owner && owner.getEmail().toLowerCase() === config.alfortOwner);
    }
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
    if (command.remove_separator === true && prefix.endsWith('\n\n')) prefix = prefix.slice(0, -2);
    next = prefix + command.block + suffix;
  }
  return next.length <= 50000 ? next : null;
}

function alfortWriteProtocol_(config) {
  return config.alfortProgress ? 'alfort_progress_v1' : 'alfort_roundtrip_v1';
}

function alfortResultCommands_(config, result) {
  var commands = result.alfort_commands;
  if (result.protocol !== alfortWriteProtocol_(config) || result.mode !== 'read_write'
      || result.status !== 'checked' || result.diagnostic !== 'ALFORT_WRITE_WINDOW'
      || 'feedback' in result || 'vehicle_choices' in result || !Array.isArray(commands) || commands.length > 20) {
    throw new Error('ALFORT_WRITE_NOT_CONFIRMED');
  }
  var rows = new Set(), keys = new Set();
  commands.forEach(function(command) {
    if (!command || typeof command !== 'object' || Array.isArray(command)
        || !Number.isInteger(command.row_number) || command.row_number < 3 || command.row_number > 5000
        || typeof command.source_key !== 'string' || !/^\d{4}-\d{2}-\d{2}\|[A-HJ-NPR-Z0-9]{17}$/.test(command.source_key)
        || typeof command.order_number !== 'string' || !/^G-\d{6,}$/.test(command.order_number)
        || !(command.previous_block === null || alfortBlockValid_(command.previous_block, command.order_number))
        || rows.has(command.row_number) || keys.has(command.source_key)) throw new Error('ALFORT_WRITE_NOT_CONFIRMED');
    var undo = config.alfortProgress && command.block === '' && command.complete === false && command.previous_block !== null;
    if (!(undo || alfortBlockValid_(command.block, command.order_number))
        || (config.alfortProgress
          ? typeof command.complete !== 'boolean' || typeof command.generation !== 'string'
            || !alfortNonceValid_(command.generation.toLowerCase())
            || Object.keys(command).some(function(field) {
              return ['row_number', 'source_key', 'order_number', 'block', 'previous_block', 'complete', 'generation', 'remove_separator'].indexOf(field) < 0;
            })
            || (undo ? typeof command.remove_separator !== 'boolean'
              : ('remove_separator' in command && command.remove_separator !== false))
          : ['complete', 'generation', 'remove_separator'].some(function(field) { return field in command; }))) {
      throw new Error('ALFORT_WRITE_NOT_CONFIRMED');
    }
    rows.add(command.row_number); keys.add(command.source_key);
  });
  return commands;
}

function alfortCheckRow_(snapshot, command) {
  var index = command.row_number - 1;
  return alfortUniqueVisit_(snapshot, command.source_key, index) && alfortWritable_(snapshot, index)
    && !(command.previous_block === null && snapshot.values[index][8] === 'TRUE');
}

function alfortApply_(config, initial, result, automatic) {
  var commands = alfortResultCommands_(config, result);
  var window = automatic ? automatic.active.id : alfortWindow_(config, initial);
  if (!config.alfortWrite || !window || (config.alfortProgress && !automatic)) throw new Error('ALFORT_WRITE_NOT_CONFIRMED');
  var response = { status: result.status, mode: result.mode, updated: 0, deferred: commands.length };
  if (!commands.length || Date.now() - Date.parse(initial.notesReadAt) > 90000) return response;
  var current = readerSnapshotData_(config);
  if (!current.complete || Date.now() - Date.parse(initial.notesReadAt) > 90000
      || (automatic ? !alfortAutomaticSnapshot_(config, automatic, initial, current) : alfortWindow_(config, current) !== window)) {
    return response;
  }
  var requests = [], writes = [], changes = [];
  commands.forEach(function(command) {
    var index = command.row_number - 1;
    if (!alfortCheckRow_(initial, command) || !alfortCheckRow_(current, command)
        || JSON.stringify(initial.data[index]) !== JSON.stringify(current.data[index])) return;
    var row = current.values[index];
    var note = alfortNextNote_(row[11], command);
    if (note === null) return;
    var nextCheck = !config.alfortProgress || command.complete ? 'TRUE' : row[8];
    var updates = [];
    if (!config.alfortProgress || nextCheck !== row[8]) updates.push([8, { boolValue: true }]);
    if (!config.alfortProgress || note !== row[11]) updates.push([11, { stringValue: note }]);
    if (updates.length === 0) {
      response.deferred--;
      return;
    }
    changes.push(command);
    if (automatic) writes.push(alfortAttribution_(command, row, nextCheck, note, automatic.active.nonce));
    updates.forEach(function(write) {
      requests.push({ updateCells: { start: { sheetId: Number(config.sheetGid), rowIndex: index, columnIndex: write[0] },
        rows: [{ values: [{ userEnteredValue: write[1] }] }], fields: 'userEnteredValue' } });
    });
  });
  if (!requests.length) return response;
  if (config.alfortProgress && !alfortDispatch_(config, changes)) return response;
  var pendingBeforeWrite = automatic && automatic.pending;
  if (automatic) {
    var visits = new Set(writes.map(function(item) { return item[0]; }));
    automatic.pending = automatic.pending.filter(function(item) { return !visits.has(item[0]); }).concat(writes);
    automatic.active.writeAt = Date.now();
    alfortSaveJournal_(automatic);
  }
  try { alfortBatch_(config, requests); }
  catch (error) {
    if (!config.alfortProgress || error.message !== 'ALFORT_SHEETS_REJECTED') throw error;
    automatic.pending = pendingBeforeWrite;
    delete automatic.active.writeAt;
    alfortSaveJournal_(automatic);
    return response;
  }
  if (automatic) {
    automatic.active.writeConfirmed = true;
    alfortSaveJournal_(automatic);
  }
  response.updated = changes.length;
  response.deferred -= response.updated;
  return response;
}

function alfortDispatch_(config, commands) {
  var response = readerPost_(config, { spreadsheet_id: config.spreadsheetId, sheet_gid: config.sheetGid,
    protocol: 'alfort_progress_dispatch_v1', commands: commands });
  return response.getResponseCode() === 200 && JSON.parse(response.getContentText()).valid === true;
}

function alfortBatch_(config, requests) {
  var written = UrlFetchApp.fetch('https://sheets.googleapis.com/v4/spreadsheets/'
    + encodeURIComponent(config.spreadsheetId) + ':batchUpdate', {
    method: 'post', contentType: 'application/json', followRedirects: false, muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, payload: JSON.stringify({ requests: requests })
  });
  var status = written.getResponseCode();
  if ([400, 401, 403, 404, 429].indexOf(status) >= 0) {
    var error = JSON.parse(written.getContentText()).error;
    if (error && error.code === status && typeof error.message === 'string') throw new Error('ALFORT_SHEETS_REJECTED');
  }
  if (status !== 200 || (JSON.parse(written.getContentText()).replies || []).length !== requests.length) {
    throw new Error('ALFORT_WRITE_NOT_CONFIRMED');
  }
}

function alfortReadJournal_(config) {
  var raw = PropertiesService.getScriptProperties().getProperty('ALFORT_WINDOW_JOURNAL_V1');
  var journal = raw ? JSON.parse(raw) : { book: config.spreadsheetId, gid: config.sheetGid, owner: config.alfortOwner, pending: [] };
  if (!config.alfortAutomatic || journal.book !== config.spreadsheetId || journal.gid !== config.sheetGid
      || journal.owner !== config.alfortOwner || !Array.isArray(journal.pending) || journal.pending.length > 26
      || journal.pending.some(function(entry) {
        return !Array.isArray(entry) || entry.length !== 5 || entry.slice(0, 4).some(function(hash) {
          return typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash);
        }) || !alfortNonceValid_(entry[4]);
      }) || (journal.active && (!alfortNonceValid_(journal.active.nonce)
        || !Number.isInteger(journal.active.id) || journal.active.id < 1 || journal.active.id > 2147483647
        || !Number.isFinite(journal.active.at)
        || ('progress' in journal.active && journal.active.progress !== true)))) throw new Error('ALFORT_WINDOW_RECOVERY');
  return journal;
}

function alfortSaveJournal_(journal) {
  var properties = PropertiesService.getScriptProperties();
  if (journal.active || journal.pending.length) properties.setProperty('ALFORT_WINDOW_JOURNAL_V1', JSON.stringify(journal));
  else properties.deleteProperty('ALFORT_WINDOW_JOURNAL_V1');
}

function alfortNonceValid_(nonce) {
  return typeof nonce === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(nonce);
}

function alfortWindowDescription_(active) {
  return 'Garage ALFORT temporary write ' + active.nonce;
}

function alfortWindowProtection_(config, active, protections) {
  var candidates = protections.filter(function(item) {
    return item.protectedRangeId === active.id || item.description === alfortWindowDescription_(active);
  });
  if (!candidates.length) return null;
  if (candidates.length !== 1 || candidates[0].protectedRangeId !== active.id
      || candidates[0].description !== alfortWindowDescription_(active)
      || !candidates[0].range || candidates[0].range.sheetId !== Number(config.sheetGid)
      || candidates[0].requestingUserCanEdit !== true) throw new Error('ALFORT_WINDOW_RECOVERY');
  return candidates[0];
}

function alfortWindowMetadata_(config) {
  var workbook = readerGoogleRead_(config, { fields: 'sheets(properties(sheetId),protectedRanges(protectedRangeId,range,description,requestingUserCanEdit))' });
  var sheet = (workbook.sheets || []).filter(function(item) { return String(item.properties.sheetId) === config.sheetGid; });
  if (sheet.length !== 1) throw new Error('ALFORT_WINDOW_RECOVERY');
  return sheet[0].protectedRanges || [];
}

// Progress requests with an unknown outcome keep the protection until a
// protected observation verifies the expected values for the entire batch.
function alfortRecoverWindow_(config, journal) {
  try {
    var active = journal.active;
    if (!active || !config.alfortAutomatic || !alfortOwner_(config)) throw new Error('ALFORT_WINDOW_RECOVERY');
    var observed = alfortWindowProtection_(config, active, alfortWindowMetadata_(config));
    var written = active.writeConfirmed;
    if (active.writeAt && !written) {
      var entries = journal.pending.filter(function(item) { return item[4] === active.nonce; });
      try {
        var snapshot = readerSnapshotData_(config);
        var guard = active.progress && alfortWindowProtection_(config, active, snapshot.protections);
        if (!active.progress || (observed && guard && alfortStrictProtection_(config, guard))) {
          var evidence = alfortPendingEvidence_(entries, snapshot);
          written = entries.length > 0 && entries.every(function(item) { return evidence.has(item[0]) && evidence.get(item[0]).state === 'after'; });
        }
      } catch (_) { /* A later authoritative read is required before any repeat. */ }
      if (!written && (active.progress || Date.now() - active.writeAt < 185000)) throw new Error('ALFORT_WINDOW_RECOVERY');
    }
    if (!observed && !active.addConfirmed && Date.now() - active.at < 185000) throw new Error('ALFORT_WINDOW_RECOVERY');
    if (observed) {
      try { alfortBatch_(config, [{ deleteProtectedRange: { protectedRangeId: active.id } }]); }
      catch (_) { /* A fresh read settles an ambiguous deletion. */ }
      if (alfortWindowProtection_(config, active, alfortWindowMetadata_(config))) throw new Error('ALFORT_WINDOW_RECOVERY');
    }
    if (written) journal.pending = journal.pending.filter(function(item) { return item[4] !== active.nonce; });
    delete journal.active;
    alfortSaveJournal_(journal);
  } catch (_) { throw new Error('ALFORT_WINDOW_RECOVERY'); }
}

function alfortHash_(value) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, JSON.stringify(value), Utilities.Charset.UTF_8)
    .map(function(byte) { return ('0' + (byte & 255).toString(16)).slice(-2); }).join('');
}

function alfortCommandHash_(command) {
  var fields = [command.source_key, command.order_number, command.previous_block, command.block];
  if ('generation' in command) fields.push(command.complete, command.generation, command.remove_separator);
  return alfortHash_(fields);
}

function alfortAttribution_(command, row, nextCheck, next, nonce) {
  return [alfortHash_(command.source_key), alfortCommandHash_(command), alfortHash_([row[8], row[11]]),
    alfortHash_([nextCheck, next]), nonce];
}

function alfortPendingEvidence_(entries, snapshot) {
  var pending = new Map(entries.map(function(item) { return [item[0], item]; }));
  var evidence = new Map();
  if (!snapshot.complete || !entries.length) return evidence;
  snapshot.values.slice(2).forEach(function(row, offset) {
    var visit = alfortVisit_(row), index = offset + 2;
    if (!visit.key) return;
    var key = alfortHash_(visit.key), item = pending.get(key);
    if (!item) return;
    var state = 'review';
    if (alfortUniqueVisit_(snapshot, visit.key, index) && alfortWritable_(snapshot, index)) {
      var stateHash = alfortHash_([row[8], row[11]]);
      if (stateHash === item[3]) state = 'after';
      else if (stateHash === item[2]) state = 'before';
    }
    evidence.set(key, { row: index + 1, state: state });
  });
  return evidence;
}

function alfortPendingRows_(config, journal, snapshot) {
  var evidence = alfortPendingEvidence_(journal.pending, snapshot);
  var retained = journal.pending.filter(function(item) {
    return !evidence.has(item[0]) || evidence.get(item[0]).state !== 'after';
  });
  if (retained.length !== journal.pending.length) {
    journal.pending = retained;
    alfortSaveJournal_(journal);
  }
  var expected = new Map(journal.pending.map(function(item) { return [item[0], item[1]]; }));
  var blocked = [];
  evidence.forEach(function(value) { if (value.state === 'review') blocked.push(value.row); });
  return { evidence: evidence, expected: expected, blocked: blocked };
}

function alfortSameIdentities_(before, after) {
  if (!before.complete || !after.complete || before.values.length !== after.values.length
      || JSON.stringify(before.sheet.gridProperties) !== JSON.stringify(after.sheet.gridProperties)) return false;
  return after.data.every(function(row, index) {
    return index < 2 || [0, 4].every(function(column) {
      var cell = (row.values || [])[column] || {};
      var initial = ((before.data[index] || {}).values || [])[column] || {};
      var input = cell.userEnteredValue || {}, value = cell.effectiveValue || {};
      // A protected tab can still recalculate a formula from another tab.
      // Every identity cell must be a stable literal or completely empty.
      var literal = typeof input.stringValue === 'string' || Number.isFinite(input.numberValue) || typeof input.boolValue === 'boolean';
      return (literal || !Object.keys(input).length) && JSON.stringify(input) === JSON.stringify(value)
        && JSON.stringify([input, cell.formattedValue, cell.effectiveFormat])
          === JSON.stringify([initial.userEnteredValue || {}, initial.formattedValue, initial.effectiveFormat]);
    });
  });
}

function alfortAutomaticSnapshot_(config, journal, before, after) {
  var own = alfortWindowProtection_(config, journal.active, after.protections);
  return own && alfortStrictProtection_(config, own) && alfortOwner_(config) && alfortSameIdentities_(before, after);
}

function alfortApplyAutomatic_(config, journal, initial, result, pending) {
  var commands = alfortResultCommands_(config, result);
  var response = { status: result.status, mode: result.mode, updated: 0, deferred: commands.length };
  if (!commands.length || !config.alfortWrite || !config.alfortAutomatic || !alfortOwner_(config) || journal.active
      || journal.book !== config.spreadsheetId || journal.gid !== config.sheetGid || journal.owner !== config.alfortOwner
      || Date.now() - Date.parse(initial.notesReadAt) > 90000) return response;
  if (initial.protections.some(function(item) { return item.range && Object.keys(item.range).length === 1; })) return response;
  var free = 26 - journal.pending.length;
  var eligible = commands.filter(function(command) {
    if (!alfortCheckRow_(initial, command)) return false;
    var row = initial.values[command.row_number - 1];
    var note = alfortNextNote_(row[11], command);
    if (note === null) return false;
    if (pending.expected.size) {
      var key = alfortHash_(command.source_key);
      if (pending.expected.has(key)) return pending.evidence.has(key)
        && pending.evidence.get(key).state === 'before' && pending.expected.get(key) === alfortCommandHash_(command);
    }
    if (config.alfortProgress && note === row[11] && (!command.complete || row[8] === 'TRUE')) {
      response.deferred--;
      return false;
    }
    if (!free) return false;
    free--;
    return true;
  });
  if (!eligible.length) return response;
  var nonce = Utilities.getUuid().toLowerCase();
  if (!alfortNonceValid_(nonce)) throw new Error('ALFORT_WRITE_NOT_CONFIRMED');
  var id = 1 + (parseInt(nonce.slice(0, 8), 16) % 2147483647);
  var protection = { protectedRangeId: id, range: { sheetId: Number(config.sheetGid) }, warningOnly: false,
    description: alfortWindowDescription_({ nonce: nonce }), editors: { users: [config.alfortOwner], domainUsersCanEdit: false } };
  journal.active = { id: id, nonce: nonce, at: Date.now() };
  if (config.alfortProgress) journal.active.progress = true;
  alfortSaveJournal_(journal);
  try {
    alfortBatch_(config, [{ addProtectedRange: { protectedRange: protection } }]);
    journal.active.addConfirmed = true;
    alfortSaveJournal_(journal);
    var protectedSnapshot = readerSnapshotData_(config);
    if (!alfortAutomaticSnapshot_(config, journal, initial, protectedSnapshot)
        || Date.now() - Date.parse(initial.notesReadAt) > 90000) return response;
    eligible = eligible.filter(function(command) {
      var index = command.row_number - 1;
      return JSON.stringify(initial.data[index]) === JSON.stringify(protectedSnapshot.data[index]);
    });
    protectedSnapshot.notesReadAt = initial.notesReadAt;
    var applied = alfortApply_(config, protectedSnapshot, Object.assign({}, result, { alfort_commands: eligible }), journal);
    response.updated = applied.updated;
    response.deferred += applied.deferred - eligible.length;
    return response;
  } finally { alfortRecoverWindow_(config, journal); }
}
