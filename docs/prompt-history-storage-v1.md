# Prompt history storage

The composer history remains app-owned JSONL in the current agent directory.
The existing HTTP request/response shape, origin guard, current-session-first
ordering within the same most-recent matching window, project/project-root
filters, `sessionOnly`, and 1–200 result limit are unchanged. No new session
or model invocation is involved.

Each append writes a complete JSON record between LF delimiters on an append
descriptor. The leading LF is intentional: a prior writer may have crashed
mid-record or left a complete JSON object without its newline. Appending a
bare object would silently invalidate both records on the next read. Blank
separator lines are skipped; original malformed and valid legacy bytes are
never rewritten or truncated. No multi-process transaction, atomic write of
arbitrarily long records, or fsync power-loss guarantee is claimed.

The reader takes the regular file's size from its open descriptor and reads
backward in 64 KiB asynchronous chunks, stopping at the existing result
limit. It decodes complete lines, so UTF-8 split across reads is preserved.
A 1 MiB per-record limit bounds retained line fragments; overlarge or
malformed legacy records are skipped through the preceding LF and do not
prevent reading valid older prompts. The writer retains its 100k character
display cap and refuses a resulting serialized record over 1 MiB (HTTP 400),
including oversized metadata, before opening/writing the log.
Only known record fields are retained in the result; unknown metadata is not
returned. Reads never rewrite the history. A sparse match may still require
a full backwards scan, but no allocation proportional to the entire history
file or synchronous full-file split is needed. File growth after the reader's
initial size is outside that read; concurrent in-place rewrite is not a
transactional snapshot.

Both paths use a descriptor opened nonblocking where supported and validate
that it refers to a regular file, avoiding a FIFO/device stall. The store
uses the shared application-owned dynamic agent directory helper, verified
against the actual SDK including file URLs, rather than importing the SDK.

Route tests use only isolated synthetic records. They check crash-tail and
complete non-newline legacy recovery, byte preservation, oversized records,
Unicode chunk boundaries, exact scoped ordering/limits, malformed input,
nonregular files, and dynamic profile paths.
