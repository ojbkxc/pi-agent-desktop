//! Original display-only transcript budget suggestions, never provider context.
//! Retains every selected ancestor and pins the complete source snapshot.
//! Future UI must independently verify pending decisions and obtain explicit
//! fold choice; schema alone cannot infer prose semantics.
use super::{
    digest, index, snapshot_entries, string, text_id, Entry, HistoryError, Strict, MAX_INPUT_BYTES,
    MAX_OUTPUT_BYTES,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
const MAX_RECENT_TURNS: usize = 1000;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetError {
    InvalidWire,
    InputTooLarge,
    InvalidPolicy,
    History(HistoryError),
    SnapshotChanged,
    MissingAncestor,
    OutputTooLarge,
    InvalidPlanDigest,
    PlanChanged,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    schema_version: u16,
    kind: String,
    session_id: String,
    entries: Vec<Value>,
    selected_leaf_id: String,
    expected_snapshot_sha256: String,
    target_expanded_source_bytes: usize,
    keep_recent_user_turns: usize,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Disposition {
    Protected,
    EligibleExpanded,
    SuggestedFold,
}
/// Reference only: hash binds recorded canonical entry, not external authority.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryReference {
    pub entry_id: String,
    pub canonical_sha256: String,
    pub canonical_bytes: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayUnit {
    pub disposition: Disposition,
    pub source_bytes: usize,
    pub entries: Vec<EntryReference>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanPayload {
    pub schema_version: u16,
    pub kind: &'static str,
    pub session_id: String,
    pub selected_leaf_id: String,
    pub snapshot_sha256: String,
    pub source_entry_count: usize,
    pub selected_entry_count: usize,
    pub selected_source_bytes: usize,
    pub target_expanded_source_bytes: usize,
    pub keep_recent_user_turns: usize,
    pub protected_source_bytes: usize,
    pub suggested_fold_source_bytes: usize,
    pub expanded_source_bytes: usize,
    pub budget_met: bool,
    pub presentation_suggestion_only: bool,
    pub source_mutation_authorized: bool,
    pub execution_authorized: bool,
    pub units: Vec<DisplayUnit>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayBudgetPlan {
    pub payload: PlanPayload,
    pub plan_sha256: String,
}
fn hash(domain: &[u8], bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(domain);
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}
fn only(value: &Value, allowed: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|fields| fields.keys().all(|key| allowed.contains(&key.as_str())))
}
fn known_entry(entry: &Entry<'_>) -> bool {
    entry.kind == "message"
        && only(
            entry.value,
            &["type", "id", "parentId", "timestamp", "message"],
        )
}
fn plain_blocks(content: &Value) -> bool {
    content.as_array().is_some_and(|blocks| {
        !blocks.is_empty()
            && blocks.iter().all(|block| {
                only(block, &["type", "text"])
                    && string(block, "type") == Some("text")
                    && string(block, "text").is_some()
            })
            && blocks
                .iter()
                .any(|block| string(block, "text").is_some_and(|text| !text.is_empty()))
    })
}
fn nonnegative(value: &Value) -> bool {
    value.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0)
}
fn usage_known(value: &Value) -> bool {
    if !only(
        value,
        &[
            "input",
            "output",
            "cacheRead",
            "cacheWrite",
            "totalTokens",
            "cost",
        ],
    ) {
        return false;
    }
    value.as_object().is_some_and(|fields| {
        fields.iter().all(|(key, value)| {
            if key == "cost" {
                only(
                    value,
                    &["input", "output", "cacheRead", "cacheWrite", "total"],
                ) && value
                    .as_object()
                    .is_some_and(|cost| cost.values().all(nonnegative))
            } else {
                nonnegative(value)
            }
        })
    })
}
fn known_user_anchor(entry: &Entry<'_>) -> bool {
    if !known_entry(entry) || entry.role() != Some("user") {
        return false;
    }
    let message = &entry.value["message"];
    only(message, &["role", "content", "timestamp"])
        && message
            .get("timestamp")
            .is_none_or(|v| v.as_u64().is_some())
        && message
            .get("content")
            .is_some_and(|v| v.is_string() || plain_blocks(v))
}
fn eligible_assistant(entry: &Entry<'_>) -> bool {
    if !known_entry(entry) || entry.role() != Some("assistant") {
        return false;
    }
    let message = &entry.value["message"];
    if !only(
        message,
        &[
            "role",
            "content",
            "stopReason",
            "api",
            "provider",
            "model",
            "usage",
            "timestamp",
        ],
    ) || string(message, "stopReason") != Some("stop")
        || !message.get("content").is_some_and(plain_blocks)
    {
        return false;
    }
    for field in ["api", "provider", "model"] {
        if message
            .get(field)
            .is_some_and(|v| !v.as_str().is_some_and(text_id))
        {
            return false;
        }
    }
    if message
        .get("timestamp")
        .is_some_and(|v| v.as_u64().is_none())
        || message.get("usage").is_some_and(|v| !usage_known(v))
    {
        return false;
    }
    true
}
fn unit(
    entries: &[Entry<'_>],
    indices: &[usize],
    disposition: Disposition,
) -> Result<DisplayUnit, BudgetError> {
    let mut refs = Vec::with_capacity(indices.len());
    let mut source_bytes = 0usize;
    for &index in indices {
        let entry = &entries[index];
        let canonical = serde_json::to_vec(entry.value).map_err(|_| BudgetError::InvalidWire)?;
        source_bytes = source_bytes
            .checked_add(canonical.len())
            .ok_or(BudgetError::OutputTooLarge)?;
        refs.push(EntryReference {
            entry_id: entry.id.to_owned(),
            canonical_sha256: hash(b"pi-independent-display-entry-v1\0", &canonical),
            canonical_bytes: canonical.len(),
        });
    }
    Ok(DisplayUnit {
        disposition,
        source_bytes,
        entries: refs,
    })
}
/// Pure bounded input; budget counts canonical selected source-entry bytes,
/// not model tokens or actual renderer memory. This does not hide anything.
pub fn plan(raw: &[u8]) -> Result<DisplayBudgetPlan, BudgetError> {
    if raw.len() > MAX_INPUT_BYTES {
        return Err(BudgetError::InputTooLarge);
    }
    let Strict(value) =
        serde_json::from_slice::<Strict>(raw).map_err(|_| BudgetError::InvalidWire)?;
    let req: Input = serde_json::from_value(value).map_err(|_| BudgetError::InvalidWire)?;
    if req.schema_version != 1
        || req.kind != "display-budget-plan"
        || !text_id(&req.session_id)
        || !text_id(&req.selected_leaf_id)
        || !digest(&req.expected_snapshot_sha256)
    {
        return Err(BudgetError::InvalidWire);
    }
    if req.target_expanded_source_bytes > MAX_INPUT_BYTES
        || !(1..=MAX_RECENT_TURNS).contains(&req.keep_recent_user_turns)
    {
        return Err(BudgetError::InvalidPolicy);
    }
    let (entries, ids) = index(&req.entries).map_err(BudgetError::History)?;
    let snapshot_sha256 =
        snapshot_entries(&req.session_id, &req.entries).map_err(BudgetError::History)?;
    if snapshot_sha256 != req.expected_snapshot_sha256 {
        return Err(BudgetError::SnapshotChanged);
    }
    let selected = *ids
        .get(req.selected_leaf_id.as_str())
        .ok_or(BudgetError::History(HistoryError::LeafNotFound))?;
    let mut branch = Vec::new();
    let mut current = selected;
    loop {
        branch.push(current);
        match entries[current].parent {
            None => break,
            Some(parent) => {
                current = *ids.get(parent).ok_or(BudgetError::MissingAncestor)?;
            }
        }
    }
    branch.reverse();
    // Never suggest a fold for current/recent turns, or any turn containing
    // non-clean assistant/metadata/tool/action entries. User anchor remains expanded.
    let starts: Vec<usize> = branch
        .iter()
        .enumerate()
        .filter_map(|(position, &idx)| {
            (entries[idx].kind == "message" && entries[idx].role() == Some("user"))
                .then_some(position)
        })
        .collect();
    let mut units = Vec::new();
    let first = starts.first().copied().unwrap_or(branch.len());
    if first > 0 {
        units.push(unit(&entries, &branch[..first], Disposition::Protected)?);
    }
    for (turn, &start) in starts.iter().enumerate() {
        let end = starts.get(turn + 1).copied().unwrap_or(branch.len());
        let older = starts.len() - turn - 1 >= req.keep_recent_user_turns;
        let following = &branch[start + 1..end];
        if older
            && known_user_anchor(&entries[branch[start]])
            && !following.is_empty()
            && following
                .iter()
                .all(|&idx| eligible_assistant(&entries[idx]))
        {
            units.push(unit(
                &entries,
                &branch[start..start + 1],
                Disposition::Protected,
            )?);
            units.push(unit(&entries, following, Disposition::EligibleExpanded)?);
        } else {
            units.push(unit(&entries, &branch[start..end], Disposition::Protected)?);
        }
    }
    let selected_source_bytes = units
        .iter()
        .try_fold(0usize, |sum, unit| sum.checked_add(unit.source_bytes))
        .ok_or(BudgetError::OutputTooLarge)?;
    let protected_source_bytes = units
        .iter()
        .filter(|unit| unit.disposition == Disposition::Protected)
        .try_fold(0usize, |sum, unit| sum.checked_add(unit.source_bytes))
        .ok_or(BudgetError::OutputTooLarge)?;
    let mut expanded_source_bytes = selected_source_bytes;
    for unit in &mut units {
        if expanded_source_bytes <= req.target_expanded_source_bytes {
            break;
        }
        if unit.disposition == Disposition::EligibleExpanded {
            unit.disposition = Disposition::SuggestedFold;
            expanded_source_bytes -= unit.source_bytes;
        }
    }
    let suggested_fold_source_bytes = selected_source_bytes - expanded_source_bytes;
    let payload = PlanPayload {
        schema_version: 1,
        kind: "display-budget-suggestion",
        session_id: req.session_id,
        selected_leaf_id: req.selected_leaf_id,
        snapshot_sha256,
        source_entry_count: req.entries.len(),
        selected_entry_count: branch.len(),
        selected_source_bytes,
        target_expanded_source_bytes: req.target_expanded_source_bytes,
        keep_recent_user_turns: req.keep_recent_user_turns,
        protected_source_bytes,
        suggested_fold_source_bytes,
        expanded_source_bytes,
        budget_met: expanded_source_bytes <= req.target_expanded_source_bytes,
        presentation_suggestion_only: true,
        source_mutation_authorized: false,
        execution_authorized: false,
        units,
    };
    let canonical = serde_json::to_vec(&payload).map_err(|_| BudgetError::InvalidWire)?;
    let plan = DisplayBudgetPlan {
        payload,
        plan_sha256: hash(b"pi-independent-display-budget-v1\0", &canonical),
    };
    if serde_json::to_vec(&plan)
        .map_err(|_| BudgetError::InvalidWire)?
        .len()
        > MAX_OUTPUT_BYTES
    {
        return Err(BudgetError::OutputTooLarge);
    }
    Ok(plan)
}
/// Recompute against untouched source and policy. SHA is an integrity pin only.
pub fn verify(raw: &[u8], expected_plan_sha256: &str) -> Result<DisplayBudgetPlan, BudgetError> {
    if !digest(expected_plan_sha256) {
        return Err(BudgetError::InvalidPlanDigest);
    }
    let current = plan(raw)?;
    if current.plan_sha256 != expected_plan_sha256 {
        return Err(BudgetError::PlanChanged);
    }
    Ok(current)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    const SESSION: &str = "fixture-session";
    fn message(
        id: &str,
        parent: Option<&str>,
        role: &str,
        content: Value,
        stop: Option<&str>,
    ) -> Value {
        let mut msg = json!({"role":role,"content":content});
        if let Some(stop) = stop {
            msg["stopReason"] = json!(stop);
        }
        json!({"id":id,"parentId":parent,"timestamp":"fixture","type":"message","message":msg})
    }
    fn text(value: &str) -> Value {
        json!([{"type":"text","text":value}])
    }
    fn add(entries: &mut Vec<Value>, id: &str, role: &str, content: Value, stop: Option<&str>) {
        let parent = entries
            .last()
            .and_then(|v| string(v, "id"))
            .map(str::to_owned);
        entries.push(message(id, parent.as_deref(), role, content, stop));
    }
    fn simple(entries: &mut Vec<Value>, user: &str, assistant: &str) {
        add(entries, user, "user", text("fixture request"), None);
        add(
            entries,
            assistant,
            "assistant",
            text("fixture completed output"),
            Some("stop"),
        );
    }
    fn source() -> Vec<Value> {
        let mut entries = Vec::new();
        add(&mut entries, "sys", "system", text("fixture system"), None);
        simple(&mut entries, "u1", "a1");
        add(
            &mut entries,
            "a1b",
            "assistant",
            text("second fixture completed output"),
            Some("stop"),
        );
        simple(&mut entries, "u2", "a2");
        add(
            &mut entries,
            "u3",
            "user",
            text("fixture tool request"),
            None,
        );
        add(
            &mut entries,
            "call",
            "assistant",
            json!([{"type":"toolCall","id":"fixture-call","name":"fixture","arguments":{}}]),
            Some("toolUse"),
        );
        add(
            &mut entries,
            "result",
            "toolResult",
            text("fixture result"),
            None,
        );
        add(
            &mut entries,
            "a3",
            "assistant",
            text("final with tool turn"),
            Some("stop"),
        );
        add(&mut entries, "u4", "user", text("fixture"), None);
        add(
            &mut entries,
            "dev",
            "developer",
            text("fixture developer"),
            None,
        );
        add(
            &mut entries,
            "a4",
            "assistant",
            text("final with developer turn"),
            Some("stop"),
        );
        add(&mut entries, "u5", "user", text("fixture"), None);
        entries.push(json!({"id":"unknown","parentId":"u5","timestamp":"fixture","type":"future_extension_entry","details":{"approval":"fixture"}}));
        add(
            &mut entries,
            "a5",
            "assistant",
            text("final with unknown turn"),
            Some("stop"),
        );
        add(&mut entries, "u6", "user", text("fixture"), None);
        add(
            &mut entries,
            "a6",
            "assistant",
            text("no confirmed stop"),
            None,
        );
        add(&mut entries, "u7", "user", text("fixture"), None);
        add(
            &mut entries,
            "a7",
            "assistant",
            text("aborted"),
            Some("aborted"),
        );
        simple(&mut entries, "u8", "a8");
        entries.last_mut().unwrap()["message"]["unknownMetadata"] = json!(true);
        simple(&mut entries, "u9", "a9");
        entries.push(message(
            "inactive",
            Some("u1"),
            "assistant",
            text("inactive fixture"),
            Some("stop"),
        ));
        entries
    }
    fn request(entries: &[Value], leaf: &str, target: usize, recent: usize) -> Vec<u8> {
        let expected = snapshot_entries(SESSION, entries).unwrap();
        request_pinned(entries, leaf, target, recent, &expected)
    }
    fn request_pinned(
        entries: &[Value],
        leaf: &str,
        target: usize,
        recent: usize,
        expected: &str,
    ) -> Vec<u8> {
        serde_json::to_vec(&json!({"schemaVersion":1,"kind":"display-budget-plan","sessionId":SESSION,"entries":entries,"selectedLeafId":leaf,"expectedSnapshotSha256":expected,"targetExpandedSourceBytes":target,"keepRecentUserTurns":recent})).unwrap()
    }
    fn ids(plan: &DisplayBudgetPlan, disposition: Disposition) -> Vec<&str> {
        plan.payload
            .units
            .iter()
            .filter(|u| u.disposition == disposition)
            .flat_map(|u| u.entries.iter().map(|entry| entry.entry_id.as_str()))
            .collect()
    }
    #[test]
    fn protected_turns_every_selected_reference_and_impossible_budget() {
        let entries = source();
        let before = serde_json::to_vec(&entries).unwrap();
        let raw = request(&entries, "a9", 0, 1);
        let result = plan(&raw).unwrap();
        assert_eq!(
            ids(&result, Disposition::SuggestedFold),
            ["a1", "a1b", "a2"]
        );
        assert_eq!(result.payload.source_entry_count, entries.len());
        assert_eq!(result.payload.selected_entry_count, entries.len() - 1);
        let refs: Vec<_> = result
            .payload
            .units
            .iter()
            .flat_map(|u| u.entries.iter())
            .collect();
        let selected = &entries[..entries.len() - 1];
        assert_eq!(refs.len(), selected.len());
        for (reference, source) in refs.into_iter().zip(selected) {
            let bytes = serde_json::to_vec(source).unwrap();
            let mut sha = Sha256::new();
            sha.update(b"pi-independent-display-entry-v1\0");
            sha.update(&bytes);
            assert_eq!(reference.entry_id, string(source, "id").unwrap());
            assert_eq!(reference.canonical_sha256, format!("{:x}", sha.finalize()));
            assert_eq!(reference.canonical_bytes, bytes.len());
        }
        let protected = ids(&result, Disposition::Protected);
        for id in [
            "sys", "u1", "u2", "u3", "call", "result", "a3", "dev", "a4", "unknown", "a5", "a6",
            "a7", "a8", "u9", "a9",
        ] {
            assert!(protected.contains(&id), "fixture protected ID missing");
        }
        assert_eq!(
            result.payload.expanded_source_bytes,
            result.payload.protected_source_bytes
        );
        assert!(!result.payload.budget_met);
        assert_eq!(
            result.payload.selected_source_bytes,
            result.payload.expanded_source_bytes + result.payload.suggested_fold_source_bytes
        );
        assert!(result.payload.presentation_suggestion_only);
        assert!(!result.payload.source_mutation_authorized);
        assert!(!result.payload.execution_authorized);
        assert_eq!(serde_json::to_vec(&entries).unwrap(), before);
        let output = serde_json::to_string(&result).unwrap();
        assert!(!output.contains("fixture system"));
        assert!(!output.contains("fixture completed output"));
        assert!(!output.contains("fixture result"));
    }
    #[test]
    fn deterministic_oldest_complete_unit_first_and_plan_verification() {
        let entries = source();
        let all = plan(&request(&entries, "a9", MAX_INPUT_BYTES, 1)).unwrap();
        assert!(all.payload.budget_met);
        assert!(ids(&all, Disposition::SuggestedFold).is_empty());
        let first = all
            .payload
            .units
            .iter()
            .find(|unit| unit.disposition == Disposition::EligibleExpanded)
            .unwrap();
        assert_eq!(first.entries.len(), 2);
        let target = all.payload.selected_source_bytes - first.source_bytes;
        let raw = request(&entries, "a9", target, 1);
        let first_plan = plan(&raw).unwrap();
        let second = plan(&raw).unwrap();
        assert_eq!(ids(&first_plan, Disposition::SuggestedFold), ["a1", "a1b"]);
        assert_eq!(ids(&first_plan, Disposition::EligibleExpanded), ["a2"]);
        assert!(first_plan.payload.budget_met);
        assert_eq!(first_plan.plan_sha256, second.plan_sha256);
        assert_eq!(
            serde_json::to_vec(&first_plan).unwrap(),
            serde_json::to_vec(&second).unwrap()
        );
        assert_eq!(
            verify(&raw, &first_plan.plan_sha256).unwrap().plan_sha256,
            first_plan.plan_sha256
        );
        assert!(matches!(
            verify(&request(&entries, "a9", 0, 1), &first_plan.plan_sha256),
            Err(BudgetError::PlanChanged)
        ));
        assert!(matches!(
            verify(&raw, "bad"),
            Err(BudgetError::InvalidPlanDigest)
        ));
    }
    #[test]
    fn current_and_recent_turns_remain_expanded_even_when_budget_unmet() {
        let mut entries = Vec::new();
        simple(&mut entries, "u1", "a1");
        simple(&mut entries, "u2", "a2");
        simple(&mut entries, "u3", "a3");
        simple(&mut entries, "u4", "a4");
        let result = plan(&request(&entries, "a4", 0, 2)).unwrap();
        assert_eq!(ids(&result, Disposition::SuggestedFold), ["a1", "a2"]);
        assert_eq!(
            ids(&result, Disposition::Protected),
            ["u1", "u2", "u3", "a3", "u4", "a4"]
        );
        assert!(!result.payload.budget_met);
        assert!(matches!(
            plan(&request(&entries, "a4", 0, 0)),
            Err(BudgetError::InvalidPolicy)
        ));
        assert!(matches!(
            plan(&request(&entries, "a4", MAX_INPUT_BYTES + 1, 2)),
            Err(BudgetError::InvalidPolicy)
        ));
    }
    #[test]
    fn complete_snapshot_including_inactive_branch_and_exact_selected_tip() {
        let mut entries = source();
        let original = snapshot_entries(SESSION, &entries).unwrap();
        let raw = request_pinned(&entries, "a9", 0, 1, &original);
        let result = plan(&raw).unwrap();
        let session = SESSION.to_owned();
        let mut old = Sha256::new();
        old.update(b"pi-independent-history-v1\0");
        old.update(serde_json::to_vec(&(&session, &entries)).unwrap());
        assert_eq!(original, format!("{:x}", old.finalize()));
        assert!(matches!(
            verify(
                &request_pinned(&entries, "inactive", 0, 1, &original),
                &result.plan_sha256
            ),
            Err(BudgetError::PlanChanged)
        ));
        entries.last_mut().unwrap()["message"]["content"] = text("changed inactive fixture");
        let changed = request_pinned(&entries, "a9", 0, 1, &original);
        assert!(matches!(plan(&changed), Err(BudgetError::SnapshotChanged)));
        assert!(matches!(
            verify(&changed, &result.plan_sha256),
            Err(BudgetError::SnapshotChanged)
        ));
        assert!(matches!(
            plan(&request(&entries, "not-there", 0, 1)),
            Err(BudgetError::History(HistoryError::LeafNotFound))
        ));
    }
    #[test]
    fn incomplete_duplicate_cycle_and_duplicate_keys_fail_closed() {
        let entries = vec![message(
            "a",
            Some("missing"),
            "assistant",
            text("fixture"),
            Some("stop"),
        )];
        assert!(matches!(
            plan(&request(&entries, "a", 0, 1)),
            Err(BudgetError::MissingAncestor)
        ));
        let mut entries = source();
        entries.push(message(
            "cycle-x",
            Some("cycle-y"),
            "assistant",
            text("fixture"),
            Some("stop"),
        ));
        entries.push(message(
            "cycle-y",
            Some("cycle-x"),
            "assistant",
            text("fixture"),
            Some("stop"),
        ));
        assert!(matches!(
            plan(&request(&entries, "a9", 0, 1)),
            Err(BudgetError::History(HistoryError::CyclicHistory))
        ));
        let mut entries = source();
        entries.push(entries[0].clone());
        assert!(matches!(
            plan(&request(&entries, "a9", 0, 1)),
            Err(BudgetError::History(HistoryError::DuplicateEntry))
        ));
        let entries = source();
        let raw = String::from_utf8(request(&entries, "a9", 0, 1)).unwrap();
        let duplicate = raw.replace(
            "\"schemaVersion\":1",
            "\"schemaVersion\":1,\"schemaVersion\":1",
        );
        assert!(matches!(
            plan(duplicate.as_bytes()),
            Err(BudgetError::InvalidWire)
        ));
    }
    #[test]
    fn exact_known_schema_conservative_terminal_success_only() {
        let mut entries = Vec::new();
        simple(&mut entries, "u1", "a1");
        entries.last_mut().unwrap()["message"]["usage"] = json!({"input":1,"output":2,"cacheRead":0,"cacheWrite":0,"totalTokens":3,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}});
        simple(&mut entries, "u2", "a2");
        entries.last_mut().unwrap()["message"]["usage"] = json!({"unknown":1});
        simple(&mut entries, "u3", "a3");
        entries.last_mut().unwrap()["message"]["content"] =
            json!([{"type":"text","text":"fixture","signature":"unknown"}]);
        simple(&mut entries, "u4", "a4");
        entries.last_mut().unwrap()["message"]["stopReason"] = json!("error");
        simple(&mut entries, "u5", "a5");
        entries.last_mut().unwrap()["message"]["content"] =
            json!([{"type":"thinking","thinking":"fixture"},{"type":"text","text":"fixture"}]);
        simple(&mut entries, "u6", "a6");
        entries.last_mut().unwrap()["approval"] = json!(true);
        simple(&mut entries, "u7", "a7");
        let result = plan(&request(&entries, "a7", 0, 1)).unwrap();
        assert_eq!(ids(&result, Disposition::SuggestedFold), ["a1"]);
        let protected = ids(&result, Disposition::Protected);
        for id in ["a2", "a3", "a4", "a5", "a6", "a7"] {
            assert!(protected.contains(&id));
        }
    }
}
