# Move the November 2026 PQE checkpoint

The delivery has three items. Copy the Git checkout to your private repository. Move the encrypted directories and their key by separate private channels. Anyone with both the key and the encrypted directories can read the saved local credentials and database files.

| Item on the source Mac (relative to the project) | What to take |
| --- | --- |
| `artifacts/pqe-transfer-20261127/pqe-pro/` | Contents of the new Git root, including dotfiles. `pqe-pro.tar.gz` beside it contains the same tree in one directory with the file modes. |
| `artifacts/pqe-transfer-20261127/private/` | Six independent archive directories. Preserve filenames, numbered parts and each `manifest.json`. The checkout contains their expected manifest hashes in [private-index.json](private-index.json). |
| `artifacts/.pqe-transfer-keys-20261127/transfer-key.pem` | Private decryption key. Deliver separately and restrict access to its owner. No existing account credentials or cloud service are needed to read the transfer. |

The top-level `SHA256SUMS` beside the Git tarball verifies that file with `shasum -a 256 -c SHA256SUMS`. The [Git file inventory](git-files.sha256) inside the checkout covers the portable files except the inventory itself. From the checkout root on macOS use `shasum -a 256 -c docs/handoff/git-files.sha256` (on Linux use `sha256sum -c`). From a Git clone, byte-preserving checkout and executable modes matter. The source member verifier is `python3 docs/handoff/transfer.py`. The private archive reader uses Python 3.8+ and OpenSSL 3 with CMS AES-GCM support. To inspect or extract the reconstructed files use zstd and a tar reader with PAX/sparse-file support.

## GitHub repository

Use the folder named `pqe-pro` as your repository root. For a new private GitHub repository with that name, upload the contents of this folder, including `.github/`, the dotfiles and the executable scripts. After cloning it elsewhere, open `HANDOFF.md`. The source machine, credentials, encrypted parts and decryption key have separate custody. For example, these local commands let you inspect the file selection before your own first commit, if the transfer folder has no Git metadata:

```sh
cd /path/to/pqe-pro
git init -b main
git add --dry-run .
```

## Private archive groups

| Group | Contents |
| --- | --- |
| `evidence-and-artifacts` | Entire historical `docs/evidence/` and pre-transfer `artifacts/`, including raw journals, profiles, snapshots, independent reviews, browser observations, SBOMs, compiled distributions and image construction contexts. Also includes the generated `dist/`, public JS outputs present at export, test-results and original CA serial file. |
| `project-runtime` | The project's `.runtime/` tree apart from the Chromium build. Contains private CA/signing materials, local profiles, journals, earlier targets, native PostgreSQL state and host tools. |
| `chromium-build` | The complete isolated Chromium build directory, including the patched app, build outputs, source checkout, tools, logs and bundle seal. |
| `dependencies` | Top-level installed `node_modules/` and `.cache/`, including machine-specific binaries. |
| `consumer-dependencies` | The installed React 18 and React 19 consumer dependencies under `tests/consumers/`. Their maintained fixtures and lockfiles are also in Git. |
| `colima-pqe-pro-offline` | Colima's project profile, project Lima instance and its data disk from the source user's home. At copying time the named profile reported stopped, with no open disk handles found. Preserve these files as an offline snapshot. The archives omit other VMs, global SSH keys, Docker account configuration and unrelated home files. |

The private groups preserve project files and normal tar metadata, including symlinks, file modes and supported sparse extents. Filesystem ACLs, extended attributes, live sockets, running processes, external symlink targets, macOS Keychain, globally installed toolchains, Codex chats and host privileges are outside this transfer. The project state and chat outcomes needed for continuation are summarized in [HANDOFF.md](../../HANDOFF.md). Use a case-sensitive POSIX filesystem where possible and allocate room for the expanded data. The two VM disk files alone have a combined nominal size of 120 GiB. Filesystem support for sparse files affects actual disk use.

## Read private evidence on another machine

Start in the cloned Git root. In the following example replace the three absolute paths with local paths. Homebrew macOS users can supply the OpenSSL 3 binary using `--openssl "$(brew --prefix openssl@3)/bin/openssl"`.

```sh
python3 docs/handoff/transfer.py \
  --private-root /path/to/private \
  --key /separate/path/transfer-key.pem \
  --group evidence-and-artifacts \
  --output /path/to/private-recovery
```

Omit `--output` to authenticate and verify without writing a plaintext archive. Omit `--group` to verify all groups. The helper checks the Git-bound manifest hash, each numbered ciphertext hash, the authenticated decryption and the full compressed-stream hash. With an output directory it creates owner-readable tar.zst files and refuses to replace existing outputs. Keep reconstructed data outside Git. On a trusted host, inspect one group before extracting into a new private directory:

```sh
zstd -dc /path/to/private-recovery/evidence-and-artifacts.tar.zst | tar -tf - | less
mkdir -m 700 /path/to/private-recovery/evidence-tree
zstd -dc /path/to/private-recovery/evidence-and-artifacts.tar.zst | tar -xpf - -C /path/to/private-recovery/evidence-tree
```

For the first offline task, read the restored journals under `evidence-tree/docs/evidence/pro/` alongside the checked-in reports. The original files contain absolute source-host paths. Resolve them against the snapshot for reading, preserving the original bytes and hashes. Keep the database and VM archives in isolated recovery directories. Starting or importing them over a live cluster, copying a retained guard into service, or reusing the source machine's authority on a new daemon would change operational state. A physical boot, database restore and workload on the destination have yet to be verified.

The earlier `pqe-full.tar.gz` in conversation history belonged to a different checkpoint. These files contain the November 13 stopping point and the November 27 migration record.
