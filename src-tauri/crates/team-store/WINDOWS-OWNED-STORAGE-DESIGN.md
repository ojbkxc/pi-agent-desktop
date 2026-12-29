# Windows owned V2 storage admission: deliberately unimplemented

Round 17 is an executable **design contract**, not a Windows storage
implementation. `src/windows_owned_contract.rs` is reachable only through
`#[cfg(test)]`. It operates on synthetic observations and returns
`PredicatesSatisfiedOnly`, never a path, handle, writer capability, or
execution/import/approval authorization. It is not a mock Win32 success
report. The shipped `OwnedProfile`, `OwnedV2Writer`, and native probe
continue to refuse Windows. Do **not** change `nativeV2Supported` or
enable production execution based on these tests.

## Constraints and threat boundary

The first prospective Windows rehearsal should be x64, supported Windows
versions, local fixed **NTFS** only and a fresh runner-owned synthetic
profile. Reject UNC/SMB/network drives, mapped remote paths, FAT/exFAT,
ReFS until independently designed, removable/virtual/unknown volumes,
reparse points of every tag (including junctions and cloud placeholders),
alternate streams, special devices, unexpected hard links, deletion pending,
and unexpected or unconfirmed ACLs. Never accept a client-supplied path,
discover HOME, open legacy stores, or modify a real profile. The cooperative
same-user trust boundary is equivalent to the Unix prototype: this is not
proof against an administrator, SYSTEM, a compromised same-user process,
filesystem filter driver, whole-profile substitution across launches, or a
hostile backup/rollback attack. Do not extrapolate ordinary observed race
detection into a Windows sandbox.

## Concrete Win32 seam (not exercised)

Use RAII owned HANDLEs on every successful open, close only owned handles,
non-inheritable (no duplicated handle ownership), validate NTSTATUS/Win32
return values before consuming any output, bounded buffers, and no path
normalization/retry on failure. The cached windows-sys 0.61.2 source contains
`NtCreateFile` under `Wdk_Storage_FileSystem` and the file/security APIs under
`Win32_Storage_FileSystem` and `Win32_Security_Authorization`. Binding presence
does **not** establish supported target behavior. No dependency or features
were added in Round 17.

| Design requirement | Candidate API / required observation | Unresolved Windows validation |
|---|---|---|
| Root bootstrap | Trusted runner opens its validated local volume/parent anchor first; hold every verified ancestor, then derive only the fixed app-owned profile name. A `CreateFileW` call with `FILE_FLAG_OPEN_REPARSE_POINT` on an arbitrary absolute path is insufficient: it addresses the opened object, not all previously traversed ancestors. | Test root and ancestor reparse substitution, alternate volume/drive mappings and pre-existing compatible handles. Never fallback to a path-only root. |
| Child traversal and creation | `NtCreateFile` with `OBJECT_ATTRIBUTES.RootDirectory` set to the retained parent handle, one exact generated component; use `FILE_OPEN` for existing, `FILE_CREATE` for fresh. No `FILE_OPEN_IF`, supersede, overwrite, or truncation. `FILE_OPEN_REPARSE_POINT` candidate only, validate returned type and reparse attributes before use. Do not assume arbitrary flag combinations (e.g. `FILE_DIRECTORY_FILE` + reparse bypass, or `OBJ_DONT_REPARSE`) are supported by user-mode on every target. | Actual supported Windows builds/NTFS tests must establish relative behavior, no fallback, and stable parent/child relationships under ordinary races. If the supported API composition cannot establish this boundary, keep refusing. |
| Names | Fixed root/namespace and marker/DB/lease names; reversible lowercase hex team component from the exact logical V2 team ID, not raw provider/user names. Confirm exact physical child name through handle query, forbid separators, colon/ADS, DOS devices, trailing spaces/dots, aliases and ambiguous casing. | Test case-sensitive-directory flags, case aliases, 8.3 short names, reserved names and Unicode device lookalikes. A basename string alone proves no containment. |
| Physical identity | `GetFileInformationByHandleEx(FileIdInfo)`: compare complete 128-bit ID and volume serial; retain handles while comparing. `FileAttributeTagInfo`: reject reparse bit **or** tag; `FileStandardInfo`: expected directory/file, not delete-pending, regular files exactly one link. `FileStreamInfo`: reject unexpected streams, query ambiguity. `GetVolumeInformationByHandleW` plus separately verified fixed local volume identity; filesystem name alone does not establish locality. | Test distinct IDs sharing low bytes, hardlink insertion, copied scope files, volume moves, raw path/namespace switches, query failures and ordinary replacement. Do not equate stored ID across reboot with cryptographic permanence. |
| Owner / ACL | Independently obtain expected process user SID via token query; create private app-owned subtree/object using explicit protected security descriptor at creation. `GetSecurityInfo(SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION)` from the retained handle with `READ_CONTROL`; validate SID and descriptor/DACL presence/control flags, ACE types/rights, and verify expected owner and narrow user/SYSTEM allowlist. Refuse NULL/malformed/unknown/inherited/extra grants; no privilege escalation to query. Do not inherit permissive default ACL then fix it later. | Exact allowed masks, ACL propagation, admin/system trust, handle inheritance, deny ACE behavior and cleanup require actual tests. Owner equality alone does not suffice; no guessed POSIX mode mapping. |
| Share modes and lease | Keep retained directory and immutable marker handles with read-only sharing and no delete sharing (validate compatibility with actual directory creation and SQLite). DB pin and dedicated `owned-v2-writer.lock` permit read/write sharing but not delete; use a **separate** fixed, exclusively created, pinned lease file so application ownership does not interfere with SQLite's byte-range locks. `LockFileEx` exclusive + fail-immediately, byte [0,1); wait for definitive granted result, not asynchronous pending. Retain handle through connection closure; never unlink/recreate lock or take over by PID/timeout. A terminated process's lock may not clear immediately; contention remains Busy, never forced unlock. Readers do not take the writer lease. | Prove cross-process exclusion with actual two-process contention, compatible sharing, failed/unknown lock, stale handle, abrupt process exit and eventual explicit recovery. Check delete/rename/reparse attempts and already-held conflicting handles. A lock on an arbitrary file is not lease evidence. |
| Durable scope and DB | Bind exact logical profile/team/incarnation/plan and optional reviewed digest, physical IDs of profile root, namespace, profile marker, team dir, team marker, plan pin, DB and lease. Exclusive fixed reservations, sync immutable marker before SQLite init; `FlushFileBuffers` file handles and explicit NTFS metadata ordering experiments. Retain all identity/ACL/name evidence and re-check before/after read or transaction. | Win32 file flush is not proof of directory-entry reachability or atomicity across NTFS and SQLite. Simulate interruption at every reservation/marker/init boundary; incomplete tree unavailable, collision is not rollback, never repair/delete/retry automatically. |
| SQLite VFS | **Blocking dependency**. Existing path-based Windows VFS can reopen DB and create sidecars independently; a checked pathname and before/after ID comparison do not establish relative opens or safe sidecar placement. Require a reviewed handle-backed, confined VFS/adapter for SQLite DB, rollback journal, WAL/SHM (if ever allowed), temp files and all open/delete/access/fullpath callbacks, no external or default VFS fallback. First slice keeps DELETE journal/FULL durability, rejects existing sidecar/hot journal on resume; read-only replay never repairs. | Need actual Windows SQLite VFS transaction/locking/sync/temp behavior proof (including real sidecar placement, failure/crash and rename races). No VFS implementation or compatibility assertion in Round 17. |
| Receipt | Exact pinned scope/lease and complete bounded replay, reviewed revision/head before resume, no auto-resubmit. Durable commit and exact applied/duplicate outcomes plus verified post-state required. If attempted and ack/identity/lease/SQLite evidence lost, Unknown; if never attempted, NotAttempted. | Actual transaction interruption/SQL I/O, domain rollback, exact idempotency, stale revision, ambiguous acknowledgement, retry only after explicit reconciliation. |

### Primary references

- [NtCreateFile user-mode reference](https://learn.microsoft.com/en-us/windows/win32/api/winternl/nf-winternl-ntcreatefile) and [OBJECT_ATTRIBUTES](https://learn.microsoft.com/en-us/windows/win32/api/ntdef/ns-ntdef-_object_attributes): relative parent handle/name and open semantics; not a blanket assurance of ancestor no-reparse or TOCTOU safety.
- [CreateFileW](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew): sharing, path interpretation and final-object reparse flag.
- [GetFileInformationByHandleEx](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-getfileinformationbyhandleex), [FILE_ID_INFO](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_id_info), [FILE_STANDARD_INFO](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_standard_info): handle-based identity and metadata.
- [GetSecurityInfo](https://learn.microsoft.com/en-us/windows/win32/api/aclapi/nf-aclapi-getsecurityinfo): handle-based security descriptor and required access.
- [LockFileEx](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-lockfileex): nonblocking exclusive ranges, asynchronous completion and process/handle close semantics.

## Executable contract and acceptance order

The pure Rust design tests enforce the hypothetical admission graph, exact
scope and review pin, full IDs, per-hop verification, known local NTFS,
regular/single-link/non-reparse/non-ADS files, private ACL classification,
sharing, exclusive fresh creation, dedicated synchronous lease, VFS proof,
complete journal and checkpoint. Tests reject missing/unknown evidence.
They distinguish a committed/verified result from an ambiguous or
unattempted result. This is intentionally **test-only**; none of its evidence
structs can construct a real adapter.

Follow-on actual Windows CI gates, in order:

1. Preserve the existing unsupported-platform/no-fallback test on actual
   Windows. Add runner-owned local NTFS **read-only** handle traversal audit
   (all above negative cases) and prove no bytes outside the explicit test
   root are read or modified. Keep native V2 unsupported.
2. Implement only scope/marker reservation and dedicated lease under that
   same root, actual two processes, unique creation, immutable pins,
   interrupted create/ordinary replacement and cleanup without repair.
3. Implement/review a Windows-confined SQLite VFS; use actual transactions,
   real sidecars and fixture data, no live/user HOME. Tee exact result
   receipt and native state from one CI run. Test real process interruption
   and explicit reconciled resume, no hidden path fallback.
4. Repeat across the supported Windows versions/architectures and volume
   policies. Only then consider a gated synthetic Windows native IPC
   rehearsal. Keep production enablement separately authorized and reviewed.

Passing the existing Windows refusal test, these synthetic predicates, or
a successful Windows compile is not evidence of actual Windows storage
admission, cross-process ownership, crash safety, or user-data migration.

## Round 18: actual Win32 fixture probe (CI still required)

`tests/windows_owned_fixture.rs` now contains a **Windows-only ignored
integration test**, not a runtime adapter. It is compiled only for Windows
and invoked by the separate actual Windows fixture CI job:

```powershell
$env:PI_WINDOWS_OWNED_FIXTURE_TEST = "1"
cargo test --manifest-path src-tauri/crates/team-store/Cargo.toml --locked --offline --test windows_owned_fixture -- --ignored --exact windows_owned_fixture_real --nocapture
```

The runner must supply `RUNNER_TEMP`. It creates one fresh uniquely named
directory below that opt-in root and only fixed synthetic filenames. The
actual root and fixture handles must report local fixed NTFS by
`GetVolumeInformationByHandleW`, volume-GUID
`GetFinalPathNameByHandleW` and `GetDriveTypeW`. It refuses any unconfirmed
metadata/volume, reparse root leaf, or missing fixture opt-in. It never reads
legacy stores, HOME discovery, real accounts, SQLite, or model execution.
The test-only Windows dev-dependency pins existing cached windows-sys
0.61.2; desktop Cargo.lock resolver is unchanged because dev-dependencies
of a dependency crate are not in the desktop build graph.

Actual assertions (all required, no privilege-failure-as-skip):

- Exclusive fresh file creation and collision, content retained. Full
  `FILE_ID_INFO` volume + 128-bit file identity from actual File handles;
  ordinary directory vs regular single-link file; copied bytes produce a
  different file ID.
- Hard-linked alias has the same complete ID with two links and fails the
  proposed single-link policy. After removal the regular target is unchanged.
  Actual std Windows symlink within the generated root is opened with
  `FILE_FLAG_OPEN_REPARSE_POINT` using a metadata-only handle, must show its
  own ID, reparse attribute/tag, and must not be classified as the ordinary
  target. Required symlink privilege absent means the CI gate **fails**.
- Actual share-delete denial while a generated regular file is held, no
  fallback rename; same ID retained.
- Dedicated ordinary lease file, synchronous exclusive nonblocking
  `LockFileEx` range [0,1), actual child process denied with
  `ERROR_LOCK_VIOLATION`, subsequent child acquires then exits with lock held
  and no Rust destructors. Parent explicitly verifies the same file ID and
  observes eventual release within five seconds (bounded test only; no
  production lease stealing or retry). Child has only a validated generated
  component and exact expected ID, not a supplied filesystem path.
- Fixed-name cleanup of the temporary fixture after all native checks; no
  recursive untrusted-path deletion. A changed fixture identity refuses
  cleanup. The success marker is emitted only after the checks and removal
  succeed:
  `windows-owned-fixture-v1: local-ntfs file-id hardlink reparse-leaf fresh-create lease-cross-process crash-release cleanup verified`.

The test is deliberately *not* a proof of secure handle-relative traversal.
It uses a trusted test-runner temp root and path-based std operations
restricted to generated objects; leaf no-follow does not prove ancestor
containment, DACL custody, alternate stream enumeration, race-proof
physical root admission, or the secure SQLite VFS. The proposed Windows
stage-1/2 native adapter remains unimplemented. No support flag, product
storage interface, or existing Windows native refusal changed. Actual
Windows execution and compiled test output must be verified from CI;
Linux build/test only establishes the retained contract/refusal code path,
not execution or even target compilation of this Windows-only test.
