"""Verify the portable checkout or reconstruct a private tar.zst without extracting it."""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
SOURCE_MANIFEST = (
    ROOT / 'docs/evidence/pro/2026-11-13T14-26-59.485Z-performance-pg17-comparison'
    / 'control-cpu-review-v1/source-manifest.json'
)
SOURCE_MANIFEST_SHA256 = '71cfb8722ee2b4abb11be2b3d1ba9a12145d36a42bfc4b22c8776a543f31645b'


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as file:
        for block in iter(lambda: file.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def check_checkout():
    if digest(SOURCE_MANIFEST) != SOURCE_MANIFEST_SHA256:
        raise ValueError('Reviewed source manifest mismatch')
    manifest = json.loads(SOURCE_MANIFEST.read_text())
    expected = manifest['files']
    for name, fingerprint in expected.items():
        file = ROOT / name
        if file.is_symlink() or digest(file) != fingerprint:
            raise ValueError('Source mismatch: ' + name)
    print(f'Verified {len(expected)} reviewed source members. Source binding {manifest["sha256"]}.')


def consume_bundle(group, fingerprint, args):
    directory = args.private_root / group
    manifest_path = directory / 'manifest.json'
    if digest(manifest_path) != fingerprint:
        raise ValueError('Private manifest mismatch: ' + group)
    m = json.loads(manifest_path.read_text())
    if m['group'] != group:
        raise ValueError('Private group mismatch')
    # The output file becomes visible by its final name only after all chunks verify.
    out = None
    target = None
    h = hashlib.sha256()
    total = 0
    try:
        if args.output:
            args.output.mkdir(mode=0o700, parents=True, exist_ok=True)
            target = args.output / (group + '.tar.zst')
            if target.exists():
                raise FileExistsError(target)
            out = tempfile.NamedTemporaryFile(dir=args.output, prefix='.pqe-', delete=False)
        for index, part in enumerate(m['parts'], 1):
            if part['file'] != f'{index:05}.cms':
                raise ValueError('Unexpected part order')
            path = directory / part['file']
            if path.stat().st_size != part['bytes'] or digest(path) != part['sha256']:
                raise ValueError('Damaged or missing encrypted part: ' + str(path))
            chunk = subprocess.run(
                [args.openssl, 'cms', '-decrypt', '-binary', '-inform', 'DER',
                 '-inkey', str(args.key), '-in', str(path)],
                stdout=subprocess.PIPE, check=True,
            ).stdout
            h.update(chunk)
            total += len(chunk)
            if out:
                out.write(chunk)
        if total != m['compressedBytes'] or h.hexdigest() != m['compressedSha256']:
            raise ValueError('Reconstructed stream mismatch: ' + group)
        if out:
            out.flush()
            os.fsync(out.fileno())
            out.close()
            os.link(out.name, target)
        print(f'Verified {group}: {total} compressed bytes in {len(m["parts"])} parts.', flush=True)
    finally:
        if out:
            out.close()
            Path(out.name).unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--private-root', type=Path, help='directory containing encrypted group directories')
    parser.add_argument('--key', type=Path, help='transfer-key.pem supplied separately')
    parser.add_argument('--group', action='append', help='verify only this bundle (repeatable)')
    parser.add_argument('--output', type=Path, help='also write verified plaintext tar.zst files here')
    parser.add_argument('--openssl', default=shutil.which('openssl') or 'openssl')
    args = parser.parse_args()
    check_checkout()
    if not args.private_root:
        if args.key or args.output or args.group:
            parser.error('these options require --private-root')
        return
    if not args.key:
        parser.error('--key is required')
    index = json.loads((HERE / 'private-index.json').read_text())
    for name in args.group or index['manifestSha256']:
        if name not in index['manifestSha256']:
            parser.error('unknown group ' + name)
        consume_bundle(name, index['manifestSha256'][name], args)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
