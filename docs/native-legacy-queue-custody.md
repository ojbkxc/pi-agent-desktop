# Pinned SDK legacy queue custody limitation

The actual pinned SDK `steer` and `follow_up` input hooks can return after a
successful Stop has cleared the then-visible queue. The legacy SDK method may
then enqueue the old input while idle. A later explicit prompt can drain that
old input. The real faux-provider regression
`lib/rpc-manager-command-completion.integration.test.mjs` records both observed
cases, without a real provider or user content. It is **not** a correctness
claim that such late input should be sent. Invert these assertions when
a real, complete safe cancellation boundary is available.

The ordinary idle timer and idle-cap now retain unresolved RPC mutations
irrespective of SDK running status; forced Stop policy is unchanged. This
protects only outstanding operation lifetime, not settled native queue custody.

## Required cancellation and queue-ownership contract

* Bind a cancellation/admission receipt to exact session incarnation,
  prompt/queue ID, and generation. The SDK must check it immediately before
  native enqueue, or the app must own legacy queue admission end to end.
* Preserve original/normalized content and attachment identity under stable
  IDs, and permit atomic compare-and-transfer of **all** queue content on
  eviction or credential revocation. Text-only clear results and partial
  next-turn peeks are not complete custody evidence.
* Distinguish accepted, confirmed-unsent, and uncertain effects; never
  automatically replay uncertain work. A held review state must prevent
  dispatch until explicit user choice, without losing unrelated messages.
* Do not block required capability revocation merely because input is held,
  and never clear/rebuild native queues to guess individual queue contents.

Until the contract exists, do not advertise complete Stop cancellation of
these legacy SDK methods or exact preservation of their native queue across
wrapper retirement. Do not enable a partial fence that silently discards
unrelated messages or attachments.

## Independent development experiment: owned input admission

The process-local `lib/owned-input-admission.ts` fixture binds session,
incarnation, generation, message ID and requested delivery kind to an
immutable original/normalized snapshot, with ordered attachment IDs and
SHA-256 byte evidence. Pure preparation is separated from a synchronous
one-shot owner claim and immediate SDK invocation. The queue owner must
retain the original item until an authoritative receipt; failed claims
are uncertain, even when this call did not invoke anything, because a
different attempt might already have claimed it. An observed late SDK
acceptance after revocation is also not completion or authority to mutate
a newer incarnation. Tests use the actual paused ComposerQueue and a
pinned faux SDK session, not live providers. The adapter's receipts describe
only its invocation, not durable authority or permission to replay. It is
not imported by production transport or legacy queue admission. The existing
legacy asynchronous SDK hook limitation is unchanged.
