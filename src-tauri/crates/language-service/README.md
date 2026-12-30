# PIXH language service (development)

Original, dependency-free Rust LSP 3.17 base protocol framing. The 8 KiB header and 4 MiB body caps are local development policy, not LSP protocol-mandated limits. A malformed byte stream becomes terminal; a new decoder requires a new connection.

This crate does not parse JSON-RPC semantics, launch language servers, read project files, or expose a production tool. The existing compatible extensions remain unchanged. Later development must verify initialization, cancellation, document versioning, diagnostics and navigation against owned fixtures before integrating or replacing any extension.
