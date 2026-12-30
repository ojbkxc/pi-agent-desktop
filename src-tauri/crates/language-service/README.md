# PIXH language service (development)

Original Rust LSP 3.17 base protocol framing and strict JSON-RPC 2.0 envelope classification. The framing layer uses only the standard library; the envelope uses the same pinned serde and serde_json versions/checksum-locked transitive sources as session-runtime. The 8 KiB header and 4 MiB body caps are local development policy, not LSP protocol-mandated limits. A malformed byte stream becomes terminal; a new decoder requires a new connection.

This crate does not dispatch JSON-RPC messages, launch language servers, read project files, or expose a production tool. Method-specific schemas remain unvalidated until a later layer. A null result with a known ID is distinct from an uncorrelated error. The existing compatible extensions remain unchanged. Later development must verify initialization, cancellation, document versioning, diagnostics and navigation against owned fixtures before integrating or replacing any extension.
