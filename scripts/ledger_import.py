#!/usr/bin/env python3
"""Create a private source backup and typed-cell import payload from XLSX or Google Sheets.

This tool performs no network requests, application writes or formula evaluation.
Usage: python scripts/ledger_import.py SOURCE.xlsx --output-directory PRIVATE_DIR
       python scripts/ledger_import.py SOURCE.json --profile orders --output-directory PRIVATE_DIR
"""

import argparse
from collections import Counter
from datetime import datetime, timezone
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import tempfile

from ledger_google import read_google_snapshot
from ledger_profiles import PROFILE_VERSION, PROFILES, classify_profile
from ledger_sections import classify_sheet
from ledger_xlsx import XlsxReader


ROOT = Path(__file__).resolve().parents[1]
FORMAT_VERSION = 1


def checksum(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def build_payload(source, imported_at=None, *, profile=None):
    source = Path(source).resolve(strict=True)
    raw = source.read_bytes()
    payload = read_payload(source.name, raw, imported_at, profile)
    if checksum(source) != payload['source']['sha256']:
        raise ValueError('Source workbook changed during import. No snapshot was written.')
    return payload


def read_payload(name, raw, imported_at, profile):
    source_format = 'google-sheets' if Path(name).suffix.casefold() == '.json' else 'xlsx'
    if profile is not None and profile not in PROFILES:
        raise ValueError(f'Unknown ledger profile: {profile}')
    if source_format == 'google-sheets':
        if not profile:
            raise ValueError('Google Sheets snapshots require an explicit ledger profile.')
        sheet, metadata = read_google_snapshot(raw)
        classify_profile(sheet, profile)
        sheets = [sheet]
    else:
        reader = XlsxReader(BytesIO(raw))
        try:
            source_sheets = reader.sheet_list()
            if profile and len(source_sheets) != 1:
                raise ValueError('A ledger profile requires one source sheet.')
            sheets = []
            for index, source_sheet in enumerate(source_sheets):
                sheet = reader.read_sheet(source_sheet, index, profile=profile)
                if profile:
                    classify_profile(sheet, profile)
                else:
                    classify_sheet(sheet)
                sheets.append(sheet)
            metadata = reader.workbook_metadata()
            metadata['formula_function_counts'] = dict(reader.function_counts)
        finally:
            reader.close()

    digest = hashlib.sha256(raw).hexdigest()
    cells = [cell for sheet in sheets for row in sheet['rows'] for cell in row['cells'].values()]
    metadata['counts'] = {'sheets': len(sheets), 'rows': sum(len(s['rows']) for s in sheets),
                          'populated_cells': len(cells),
                          'formula_cells': (sum(c['formula'] is not None for c in cells)
                                            if source_format == 'google-sheets' else
                                            sum('formula_attributes' in c for sheet in sheets for row in sheet['rows']
                                                for c in row['metadata']['cell_sources'].values())),
                          'cached_errors': sum(c['type'] == 'error' for c in cells),
                          'sheet_kinds': dict(Counter(s['kind'] for s in sheets)),
                          'sheet_visibility': dict(Counter(s['visibility'] for s in sheets))}
    warnings = [{'code': 'cached_source_snapshot',
                 'message': 'Values are the workbook source cache. Formulas were preserved and were not recalculated.'}]
    errors = metadata['counts']['cached_errors']
    if errors:
        warnings.append({'code': 'source_cached_errors', 'count': errors,
                         'message': 'Source error values are retained. Inspect sheet warnings and cell coordinates.'})
    source = {'name': name, 'sha256': digest, 'bytes': len(raw),
              'imported_at': imported_at or datetime.now(timezone.utc).isoformat()}
    if profile:
        source.update({'format': source_format, 'profile': profile, 'profile_version': PROFILE_VERSION})
    return {'format_version': FORMAT_VERSION, 'source': source,
            'sheets': sheets, 'warnings': warnings, 'metadata': metadata}


def ensure_private_directory(directory):
    directory = Path(directory).expanduser().resolve()
    if directory == ROOT or ROOT in directory.parents:
        raise ValueError('Private ledger snapshots must be outside the repository.')
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    return directory


def write_exclusive(path, data):
    """Never overwrite source snapshots or previously reviewed import payloads."""
    with tempfile.NamedTemporaryFile(dir=path.parent) as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
        Path(stream.name).chmod(0o400)
        os.link(stream.name, path)


def encode_payload(payload):
    return json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')


def create_snapshot(source, output_directory, *, profile=None):
    source = Path(source).resolve(strict=True)
    directory = ensure_private_directory(output_directory)
    if profile is not None and profile not in PROFILES:
        raise ValueError(f'Unknown ledger profile: {profile}')
    payload_path = directory / f'{profile or "main-workbook"}.private.json'
    manifest_path = directory / f'{profile + "." if profile else ""}snapshot-manifest.private.json'
    raw = source.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    extension = '.json' if profile and source.suffix.casefold() == '.json' else '.xlsx'
    backup = directory / f'source-{digest}{extension}'
    if payload_path.exists():
        if not manifest_path.exists() and not profile:
            raise ValueError('Existing payload has no integrity manifest. Choose a new private directory.')
        saved = verify_snapshot_files(payload_path, manifest_path, backup, raw, digest, profile)
        return saved, payload_path, backup

    payload = read_payload(source.name, raw, None, profile)
    if checksum(source) != digest:
        raise ValueError('Source workbook changed during import. No snapshot was written.')
    try:
        write_exclusive(backup, raw)
    except FileExistsError:
        pass
    if checksum(backup) != digest:
        raise ValueError('Existing source backup does not match the workbook checksum.')
    encoded = encode_payload(payload)
    try:
        write_exclusive(payload_path, encoded)
    except FileExistsError:
        if not profile:
            raise
        encoded = None
    saved = verify_snapshot_files(payload_path, manifest_path, backup, raw, digest, profile, encoded)
    return saved, payload_path, backup


def verify_snapshot_files(payload_path, manifest_path, backup, raw, digest, profile, expected=None):
    encoded = payload_path.read_bytes()
    manifest = {'format_version': 1, 'source_sha256': digest,
                'payload_sha256': hashlib.sha256(encoded).hexdigest(),
                'source_backup': backup.name, 'payload': payload_path.name}
    existing = json.loads(manifest_path.read_bytes()) if manifest_path.exists() else None
    if existing is not None and existing.get('payload_sha256') != manifest['payload_sha256']:
        raise ValueError('Existing payload changed after snapshot creation.')
    saved = json.loads(encoded)
    saved_source = saved.get('source', {})
    if saved_source.get('sha256') != digest or saved_source.get('profile') != profile:
        raise FileExistsError('Directory contains another workbook snapshot. Choose a new private directory.')
    if not backup.is_file() or checksum(backup) != digest:
        raise ValueError('Existing snapshot source backup is missing or changed.')
    if existing is None:
        if expected is None:
            expected = encode_payload(read_payload(saved_source['name'], raw, saved_source['imported_at'], profile))
        if encoded != expected:
            raise ValueError('Existing payload differs from the original source backup.')
        try:
            write_exclusive(manifest_path, json.dumps(manifest, indent=2).encode('utf-8'))
        except FileExistsError:
            existing = json.loads(manifest_path.read_bytes())
    if existing is not None and existing != manifest:
        raise ValueError('Existing snapshot integrity manifest differs from the payload or source backup.')
    return saved


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('--profile', choices=PROFILES, help='Explicit layout for a single source sheet.')
    parser.add_argument('--output-directory', type=Path, required=True,
                        help='Private backup directory outside the repository. Existing snapshots are never replaced.')
    args = parser.parse_args()
    payload, payload_path, backup = create_snapshot(args.source, args.output_directory, profile=args.profile)
    print(json.dumps({'payload': str(payload_path), 'source_backup': str(backup),
                      'source_sha256': payload['source']['sha256'],
                      'counts': payload['metadata']['counts']}, ensure_ascii=False))


if __name__ == '__main__':
    main()
