/* Owner-executed web app for the ALFORT direct writer. The reader stays read-only. */
function doPost(e) {
  var request, config;
  try {
    request = alfortGuardRequest_(e);
    if (!request) return alfortGuardReply_('rejected');
    config = readerConfig_();
    if (!alfortGuardSigned_(request, config.secret)) return alfortGuardReply_('rejected');
  } catch (_) {
    return alfortGuardReply_('rejected');
  }

  var status = 'uncertain', lock, locked = false;
  try {
    if (Math.abs(Date.now() - request.issued) <= 300000) {
      lock = LockService.getScriptLock();
      locked = lock.tryLock(5000);
      if (locked && Math.abs(Date.now() - request.issued) <= 300000) {
        var current = readerConfig_();
        if (current.secret === config.secret) status = alfortGuardRun_(request, current);
      }
    }
  } catch (_) {
    // Keep an ambiguous operation in the journal. Never disclose request or Google error details.
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (_) { /* Apps Script also releases the lock on exit. */ }
    }
  }
  return alfortGuardReply_(status, request);
}

function alfortGuardTarget_() {
  return {
    book: '1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U', gid: '1349432906', title: 'Оклейка',
    source: 'd3ed4130-3857-4a7f-8d7a-65575b1dc27f',
    service: 'garage-sheets-writer@garage-alfort-test.iam.gserviceaccount.com',
    journal: 'ALFORT_DIRECT_OWNER_GUARD_V1', marker: 'Garage ALFORT direct temporary write '
  };
}

function alfortGuardObject_(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function alfortGuardKey_(value) {
  return typeof value.nonce === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.nonce)
    && Number.isInteger(value.id) && value.id >= 1 && value.id <= 2147483647;
}

function alfortGuardRequest_(e) {
  var body = e && e.postData && e.postData.contents;
  if (typeof body !== 'string' || body.length > 1024) return null;
  var request = JSON.parse(body), target = alfortGuardTarget_();
  // Count keys before JSON.parse's duplicate-key normalization can hide one.
  var tokens = body.match(/"(?:\\.|[^"\\])*"\s*:/g) || [];
  if (!alfortGuardObject_(request) || Object.keys(request).length !== 7 || tokens.length !== 7
      || (request.action !== 'protect' && request.action !== 'release')
      || request.book !== target.book || request.gid !== target.gid || !alfortGuardKey_(request)
      || !Number.isSafeInteger(request.issued) || request.issued <= 0
      || typeof request.signature !== 'string' || !/^[a-f0-9]{64}$/.test(request.signature)) return null;
  return request;
}

function alfortGuardSigned_(request, secret) {
  var bytes = function(value) { return Utilities.newBlob(value).getBytes(); };
  var key = Utilities.computeHmacSha256Signature(bytes('garage-alfort-owner-guard/key/v1'), bytes(secret));
  var canonical = ['garage-alfort-owner-guard/v1', request.action, request.book, request.gid,
    request.nonce, request.id, request.issued].join('\n');
  var expected = Utilities.computeHmacSha256Signature(bytes(canonical), key);
  var difference = 0;
  for (var index = 0; index < 32; index++) {
    difference |= (expected[index] & 255) ^ parseInt(request.signature.slice(index * 2, index * 2 + 2), 16);
  }
  return expected.length === 32 && difference === 0;
}

function alfortGuardReply_(status, request) {
  var result = request ? { status: status, nonce: request.nonce, id: request.id, action: request.action }
    : { status: status };
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

function alfortGuardRun_(request, config) {
  var target = alfortGuardTarget_();
  var properties = PropertiesService.getScriptProperties();
  if (config.spreadsheetId !== target.book || config.sheetGid !== target.gid || config.sourceId !== target.source
      || config.alfortWrite !== false || config.alfortAutomatic !== false || config.alfortProgress !== false
      || properties.getProperty('ALFORT_WINDOW_JOURNAL_V1') !== null
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.alfortOwner) || config.alfortOwner === target.service
      || Session.getEffectiveUser().getEmail().toLowerCase() !== config.alfortOwner) return 'uncertain';
  var owner = SpreadsheetApp.openById(target.book).getOwner();
  if (!owner || owner.getEmail().toLowerCase() !== config.alfortOwner) return 'uncertain';

  var journal = alfortGuardJournal_(properties, target, config.alfortOwner);
  var operation = journal.operation;
  var same = operation && operation.nonce === request.nonce && operation.id === request.id;
  if (request.action === 'release') {
    if (!same || request.issued < operation.issued || operation.phase === 'refused') return 'uncertain';
    return alfortGuardRelease_(request, config, target, properties, journal);
  }

  if (same) {
    if (request.issued < operation.issued || operation.phase === 'releasing' || operation.phase === 'released') return 'uncertain';
    var previous = alfortGuardObserve_(config, target, request);
    if (operation.phase === 'refused') return previous.present ? 'uncertain' : 'refused';
    if (!previous.present) return 'uncertain';
    if (operation.phase === 'adding') alfortGuardSave_(properties, target, journal, 'protected');
    return previous.otherWindow ? 'uncertain' : 'ok';
  }

  if (request.issued <= journal.highWater || (operation && (operation.nonce === request.nonce || operation.id === request.id
      || (operation.phase !== 'released' && operation.phase !== 'refused')))) return 'uncertain';
  var before = alfortGuardObserve_(config, target, request);
  if (before.present) return 'uncertain';
  journal.highWater = request.issued;
  journal.operation = { nonce: request.nonce, id: request.id, issued: request.issued };
  if (before.otherWindow) {
    alfortGuardSave_(properties, target, journal, 'refused');
    return 'refused';
  }
  alfortGuardSave_(properties, target, journal, 'adding');
  var rejected = alfortGuardBatch_(target, { addProtectedRange: { protectedRange: {
    protectedRangeId: request.id, range: { sheetId: Number(target.gid) }, description: target.marker + request.nonce,
    warningOnly: false, editors: { users: [target.service, config.alfortOwner], domainUsersCanEdit: false }
  } } });
  var after = alfortGuardObserve_(config, target, request);
  if (after.present) {
    alfortGuardSave_(properties, target, journal, 'protected');
    return after.otherWindow ? 'uncertain' : 'ok';
  }
  if (rejected) {
    alfortGuardSave_(properties, target, journal, 'refused');
    return 'refused';
  }
  return 'uncertain';
}

function alfortGuardJournal_(properties, target, owner) {
  var raw = properties.getProperty(target.journal);
  if (raw === null) return { book: target.book, gid: target.gid, owner: owner, highWater: 0 };
  var journal = JSON.parse(raw);
  var operation = journal && journal.operation;
  if (!alfortGuardObject_(journal) || journal.book !== target.book || journal.gid !== target.gid || journal.owner !== owner
      || !alfortGuardObject_(operation) || !alfortGuardKey_(operation)
      || !Number.isSafeInteger(journal.highWater) || !Number.isSafeInteger(operation.issued)
      || operation.issued <= 0 || operation.issued > journal.highWater
      || ['adding', 'protected', 'releasing', 'released', 'refused'].indexOf(operation.phase) === -1) {
    throw new Error('ALFORT_GUARD_JOURNAL');
  }
  return journal;
}

function alfortGuardSave_(properties, target, journal, phase) {
  journal.operation.phase = phase;
  properties.setProperty(target.journal, JSON.stringify(journal));
}

function alfortGuardObserve_(config, target, request) {
  var workbook = readerGoogleRead_(config, { fields: 'spreadsheetId,sheets(properties(sheetId,title,sheetType),'
    + 'protectedRanges(protectedRangeId,range,namedRangeId,tableId,description,warningOnly,editors,'
    + 'requestingUserCanEdit,unprotectedRanges))' });
  if (!alfortGuardObject_(workbook) || workbook.spreadsheetId !== target.book || !Array.isArray(workbook.sheets)) {
    throw new Error('ALFORT_GUARD_TARGET');
  }
  var targetCount = 0, matches = [], otherWindow = false;
  workbook.sheets.forEach(function(sheet) {
    if (!alfortGuardObject_(sheet) || !alfortGuardObject_(sheet.properties)
        || !Number.isInteger(sheet.properties.sheetId)) throw new Error('ALFORT_GUARD_TARGET');
    var isTarget = sheet.properties.sheetId === Number(target.gid);
    if (isTarget) {
      if (sheet.properties.title !== target.title || sheet.properties.sheetType !== 'GRID') throw new Error('ALFORT_GUARD_TARGET');
      targetCount++;
    }
    alfortGuardList_(sheet.protectedRanges).forEach(function(item) {
      if (!alfortGuardObject_(item) || !Number.isInteger(item.protectedRangeId)) throw new Error('ALFORT_GUARD_TARGET');
      if (item.protectedRangeId === request.id || item.description === target.marker + request.nonce) {
        if (!isTarget) throw new Error('ALFORT_GUARD_COLLISION');
        matches.push(item);
      } else if (isTarget && ((alfortGuardObject_(item.range) && Object.keys(item.range).length === 1)
          || (typeof item.description === 'string' && (item.description.startsWith(target.marker)
            || item.description.startsWith('Garage ALFORT temporary write '))))) {
        otherWindow = true;
      }
    });
  });
  if (targetCount !== 1 || matches.length > 1 || (matches.length && !alfortGuardExact_(matches[0], config, target, request))) {
    throw new Error('ALFORT_GUARD_COLLISION');
  }
  return { present: matches.length === 1, otherWindow: otherWindow };
}

function alfortGuardList_(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('ALFORT_GUARD_TARGET');
  return value;
}

function alfortGuardExact_(item, config, target, request) {
  var editors = item.editors;
  if (item.protectedRangeId !== request.id || item.description !== target.marker + request.nonce
      || !alfortGuardObject_(item.range) || item.range.sheetId !== Number(target.gid) || Object.keys(item.range).length !== 1
      || (item.warningOnly !== false && item.warningOnly !== undefined) || item.requestingUserCanEdit !== true
      || item.namedRangeId || item.tableId || alfortGuardList_(item.unprotectedRanges).length
      || !alfortGuardObject_(editors) || (editors.domainUsersCanEdit !== false && editors.domainUsersCanEdit !== undefined)
      || alfortGuardList_(editors.groups).length) return false;
  var users = alfortGuardList_(editors.users).map(function(email) { return typeof email === 'string' && email.toLowerCase(); });
  return users.indexOf(target.service) !== -1 && users.every(function(email) {
    return email === config.alfortOwner || email === target.service;
  });
}

function alfortGuardBatch_(target, mutation) {
  // Only a structured, definitive Google rejection can prove an attempted add was not applied.
  // All other responses, including HTTP 200 and lost replies, require exact readback.
  try {
    var response = UrlFetchApp.fetch('https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(target.book)
      + ':batchUpdate', { method: 'post', contentType: 'application/json', followRedirects: false, muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, payload: JSON.stringify({ requests: [mutation] }) });
    var code = response.getResponseCode();
    if (code !== 400 && code !== 403) return false;
    var error = JSON.parse(response.getContentText()).error;
    return alfortGuardObject_(error) && error.code === code && typeof error.message === 'string' && error.message.length > 0
      && error.status === (code === 400 ? 'INVALID_ARGUMENT' : 'PERMISSION_DENIED');
  } catch (_) {
    return false;
  }
}

function alfortGuardRelease_(request, config, target, properties, journal) {
  var phase = journal.operation.phase;
  var before = alfortGuardObserve_(config, target, request);
  if (!before.present) {
    if (phase === 'adding') return 'uncertain';
    journal.highWater = Math.max(journal.highWater, request.issued);
    alfortGuardSave_(properties, target, journal, 'released');
    return 'ok';
  }
  if (phase === 'releasing' || phase === 'released') return 'uncertain';
  journal.highWater = Math.max(journal.highWater, request.issued);
  alfortGuardSave_(properties, target, journal, 'releasing');
  var rejected = alfortGuardBatch_(target, { deleteProtectedRange: { protectedRangeId: request.id } });
  var after = alfortGuardObserve_(config, target, request);
  if (!after.present) {
    alfortGuardSave_(properties, target, journal, 'released');
    return 'ok';
  }
  if (rejected) alfortGuardSave_(properties, target, journal, 'protected');
  return 'uncertain';
}
