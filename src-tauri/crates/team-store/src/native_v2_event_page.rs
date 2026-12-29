//! Read-only cursor pages from an already scope-verified journal replay.
//! A cursor is an exact snapshot and prefix pin, never a bearer permission.
//! Full integrity replay remains mandatory: this bounds wire payload, not
//! replay CPU/memory or SQLite work. No second writer, path or live IPC.
use crate::{
    baseline_v2_receipt::{ReplayReceiptV2, ScopeV2},
    baseline_v2_store::event_hash,
    MAX_EVENTS,
};
use serde::Serialize;
use team_domain::baseline_v2::Event;

pub(crate) const MAX_PAGE_EVENTS: usize = 8;
const MAX_PAGE_BYTES: usize = 8 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PageError {
    InvalidCursor,
    SnapshotChanged,
    CursorMismatch,
    CorruptReplay,
    LimitExceeded,
}
fn valid_digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EventPage<'a> {
    schema_version: u16,
    kind: &'static str,
    scope: &'a ScopeV2,
    snapshot_revision: u64,
    snapshot_head_sha256: &'a str,
    after_revision: u64,
    after_head_sha256: &'a str,
    next_revision: u64,
    next_head_sha256: String,
    has_more: bool,
    events: &'a [Event],
    import_authorized: bool,
    execution_authorized: bool,
}

pub(crate) fn validate_cursor(
    snapshot_revision: u64,
    snapshot_head: &str,
    after_revision: u64,
    after_head: &str,
    limit: usize,
) -> Result<(), PageError> {
    if snapshot_revision > MAX_EVENTS as u64
        || after_revision > snapshot_revision
        || !valid_digest(snapshot_head)
        || !valid_digest(after_head)
        || !(1..=MAX_PAGE_EVENTS).contains(&limit)
    {
        return Err(PageError::InvalidCursor);
    }
    Ok(())
}

/// Input must be obtained from verified owned read-only replay, not decoded
/// from an IPC/client projection. No older head is silently rebased.
pub(crate) fn from_verified_replay(
    replay: &ReplayReceiptV2,
    snapshot_revision: u64,
    snapshot_head: &str,
    after_revision: u64,
    after_head: &str,
    limit: usize,
) -> Result<String, PageError> {
    validate_cursor(
        snapshot_revision,
        snapshot_head,
        after_revision,
        after_head,
        limit,
    )?;
    if replay.revision != snapshot_revision || replay.head_sha256 != snapshot_head {
        return Err(PageError::SnapshotChanged);
    }
    if replay.revision != replay.events.len() as u64
        || replay.import_authorized
        || replay.execution_authorized
    {
        return Err(PageError::CorruptReplay);
    }
    let after = after_revision as usize;
    let next = after.saturating_add(limit).min(replay.events.len());
    let mut head = replay.scope.plan_sha256.clone();
    let mut prefix = None;
    let mut next_head = None;
    // Recompute prefix and terminal head from exact canonical event bytes,
    // not asserted client cursor hash or stale actor in-memory state.
    for i in 0..=replay.events.len() {
        if i == after {
            prefix = Some(head.clone());
        }
        if i == next {
            next_head = Some(head.clone());
        }
        if let Some(event) = replay.events.get(i) {
            if event.revision != (i + 1) as u64 {
                return Err(PageError::CorruptReplay);
            }
            let payload = serde_json::to_string(event).map_err(|_| PageError::CorruptReplay)?;
            head = event_hash(&head, &payload);
        }
    }
    if head != replay.head_sha256 {
        return Err(PageError::CorruptReplay);
    }
    if prefix.as_deref() != Some(after_head) {
        return Err(PageError::CursorMismatch);
    }
    let serialized = serde_json::to_string(&EventPage {
        schema_version: 2,
        kind: "synthetic-v2-event-page",
        scope: &replay.scope,
        snapshot_revision,
        snapshot_head_sha256: snapshot_head,
        after_revision,
        after_head_sha256: after_head,
        next_revision: next as u64,
        next_head_sha256: next_head.ok_or(PageError::CorruptReplay)?,
        has_more: next < replay.events.len(),
        events: &replay.events[after..next],
        import_authorized: false,
        execution_authorized: false,
    })
    .map_err(|_| PageError::CorruptReplay)?;
    if serialized.len() > MAX_PAGE_BYTES {
        return Err(PageError::LimitExceeded);
    }
    Ok(serialized)
}
