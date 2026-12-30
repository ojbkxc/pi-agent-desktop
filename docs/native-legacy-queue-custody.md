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
