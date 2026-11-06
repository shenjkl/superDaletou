"""Seed real encrypted-snapshot inputs for the recovery-write browser acceptance.

The product's own snapshot download route can only encrypt the live runtime
database into the browser, and a browser download cannot be addressed back as an
absolute server-side path, so the snapshot file this write family consumes is
created here from the same runtime database through the production API. The
candidate directory is protected with the real Windows ACL helper rather than a
stub so the acceptance exercises the same isolation gate the product requires.
"""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys

from dlt.encrypted_backup import create_encrypted_snapshot
from dlt.recovery import protect_private_directory

PASSWORD = 'synthetic-long-test-password'


def ledger(database):
    output = {'requests': [], 'fences': [], 'retries': [], 'candidates': [], 'restored': []}
    with closing(sqlite3.connect(database)) as db:
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'source_write_requests' in tables:
            output['requests'] = [{'request_key': key, 'operation': operation, 'object_key': object_key,
                                   'request_sha256': digest, 'request': json.loads(request),
                                   'result': json.loads(result), 'retry_of': retry_of, 'created_at': created_at}
                                  for key, operation, object_key, digest, request, result, retry_of, created_at in db.execute(
                'SELECT request_key,operation,object_key,request_sha256,request_json,result_json,retry_of,created_at '
                'FROM source_write_requests ORDER BY rowid')]
        if 'source_write_fences' in tables:
            output['fences'] = [{'request_key': key, 'operation': operation, 'request_sha256': digest,
                                 'request': json.loads(request)}
                                for key, operation, digest, request in db.execute(
                'SELECT request_key,operation,request_sha256,request_json FROM source_write_fences ORDER BY rowid')]
        if 'source_write_retries' in tables:
            output['retries'] = [{'request_key': key, 'retry_of': retry_of, 'operation': operation}
                                 for key, retry_of, operation in db.execute(
                'SELECT request_key,retry_of,operation FROM source_write_retries ORDER BY rowid')]
    directory = Path(database).resolve().parent / 'restore'

    def inspect(paths):
        entries = []
        for file in paths:
            entry = {'name': file.name, 'size': file.stat().st_size, 'quarantined': False, 'receipts': []}
            with closing(sqlite3.connect(file.as_uri() + '?mode=ro', uri=True)) as db:
                names = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if 'recovery_quarantine' in names:
                    entry['quarantined'] = bool(db.execute('SELECT count(*) FROM recovery_quarantine').fetchone()[0])
                if 'recovery_write_receipts' in names:
                    entry['receipts'] = [{'request_key': key, 'operation': operation, 'request_sha256': digest}
                                         for key, operation, digest in db.execute(
                        'SELECT request_key,operation,request_sha256 FROM recovery_write_receipts ORDER BY rowid')]
            entries.append(entry)
        return entries

    if directory.is_dir():
        output['candidates'] = inspect(sorted(directory.glob('candidate*.sqlite')))
        output['restored'] = inspect(sorted(directory.glob('restored*.sqlite')))
    return output


def main():
    directory = Path(sys.argv[1]).resolve()
    database = directory / 'browser-test.sqlite3'
    restore = directory / 'restore'
    if len(sys.argv) > 2 and sys.argv[2] == '--verify':
        print(json.dumps(ledger(database), ensure_ascii=False))
        return
    restore.mkdir(parents=True, exist_ok=True)
    protect_private_directory(restore)
    snapshot = restore / 'snapshot.dltbak'
    if snapshot.exists():
        snapshot.unlink()
    created = create_encrypted_snapshot(database, snapshot, PASSWORD)
    print(json.dumps({'snapshot': str(snapshot), 'restore_directory': str(restore), 'password': PASSWORD,
                      'database': str(database), 'created': created}, ensure_ascii=False))


if __name__ == '__main__':
    main()
