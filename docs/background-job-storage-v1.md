# Background job storage bounds

The background-job store remains an application-owned v1 JSON record and
append-only log per generated UUID. The API and process lifecycle are
unchanged. The path is resolved by the shared dynamic application-owned
agent directory helper rather than importing Pi's SDK; real SDK fixtures
compare both path resolvers.

A record must agree with the UUID in its own filename. A misfiled or
malformed record is not returned as another job, included in the list,
or supplied to normal settlement/prune logic. The original record is
left intact. The record read uses a regular-file descriptor; final
symlink or nonregular entries are rejected. This is not a new process
identity, execution receipt, or complete defense against an external
actor changing every field in an otherwise valid record.

The existing 8 MiB log budget is enforced from the size of the actual
append descriptor rather than only an in-memory count. A truncating
append uses a bounded UTF-8 encoder and writes the longest complete
scalar prefix fitting the remaining bytes: it cannot expand a cut
character into an extra replacement character. A terminal marker
survives module reload and ordinary directory aliases while the active
job retains it; later callbacks then do not resume writing. Completion
cleanup releases these process-local markers as before. An absent output is truncated, never
recreated. Final symlinks/nonregular output are refused. Existence or
write failures do not escape the data listener. Concurrent external
writers racing the descriptor size check are not serialized; the bound
applies to this application's sequential appends, not a hostile process
writing the same file.

Reads open a regular descriptor and allocate at most the existing log
cap. Normal logs retain full-read semantics; an oversized
legacy/external log gives the latest bounded window, and the HTTP detail
route still requests only 64 KiB. A tail starting inside a UTF-8 scalar
skips the partial leading character. No read changes the log or record.
Normal directory aliases work; this is not an adversarial filesystem
sandbox.

Metadata is now bounded through the coordinated [launch admission
protocol](background-job-launch-admission-v1.md). The initial record is
admitted and flushed before any child, with terminal-field headroom; a
reader and writer share the same 1 MiB UTF-8 limit. An oversized legacy
record is left untouched and skipped, not rewritten or pruned.

Actual route and store tests use synthetic records and bytes (no
background job execution or model calls). They cover wrong IDs, exact
8 MiB Unicode boundaries, external file growth, aliases, late appends
after deletion, bounded legacy reads, malformed and nonregular files,
final symlinks, and actual SDK path parity.
