use serde_json::{json, Value};
use session_history::{handle, MAX_INPUT_BYTES};
use std::{
    io::Write,
    process::{Command, Stdio},
};

fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../tests/fixtures/session-history-rust-v1.json"
    ))
    .unwrap()
}
fn request() -> Value {
    let fixture = fixture();
    json!({"schemaVersion":1,"kind":"session-history-page","requestId":"synthetic-request","sessionId":fixture["sessionId"],
        "entries":fixture["entries"],"selection":{"kind":"leaf","leafId":"main-leaf"},"tail":2,
        "excludeLeaf":false,"wholeTurns":false,"expectedSnapshotSha256":null})
}
fn ask(req: &Value) -> Value {
    serde_json::from_str(&handle(&serde_json::to_vec(req).unwrap())).unwrap()
}
fn code(req: &Value, expected: &str) {
    assert_eq!(ask(req)["code"], expected);
}
#[test]
fn actual_graph_projection_and_pinned_continuation() {
    let mut req = request();
    let result = ask(&req);
    assert_eq!(result["status"], "reply");
    let page = &result["page"];
    assert_eq!(
        page["displayEntryIds"],
        json!(["branchsummary", "main-leaf"])
    );
    assert_eq!(
        page["model"],
        json!({"provider":"synthetic-provider","modelId":"synthetic-model"})
    );
    assert_eq!(page["thinkingLevel"], "high");
    assert_eq!(page["hasMore"], true);
    req["selection"] = json!({"kind":"leaf","leafId":page["nextBefore"]});
    req["excludeLeaf"] = json!(true);
    req["expectedSnapshotSha256"] = page["snapshotSha256"].clone();
    let previous = ask(&req);
    assert_eq!(previous["status"], "reply");
    assert_eq!(
        previous["page"]["displayEntryIds"],
        json!(["answer2", "compacted"])
    );
    req["entries"][0]["message"]["content"][0]["text"] = json!("changed");
    code(&req, "snapshot_changed");
    req["expectedSnapshotSha256"] = Value::Null;
    code(&req, "invalid_selection");
}
#[test]
fn explicit_empty_fork_latest_and_gap_not_silent_latest_fallback() {
    let mut req = request();
    req["selection"] = json!({"kind":"leaf","leafId":"fork-leaf"});
    let fork = ask(&req);
    assert_eq!(
        fork["page"]["model"],
        json!({"provider":"fork-provider","modelId":"fork-model"})
    );
    assert_eq!(fork["page"]["thinkingLevel"], "off");
    req["selection"] = json!({"kind":"latest"});
    let gap = ask(&req);
    assert_eq!(gap["page"]["selectedLeafId"], "gap");
    assert_eq!(gap["page"]["ancestorGap"], true);
    assert_eq!(gap["page"]["hasMore"], false);
    assert_eq!(gap["page"]["nextBefore"], Value::Null);
    req["selection"] = json!({"kind":"empty"});
    let empty = ask(&req);
    assert_eq!(empty["page"]["rawEntries"], json!([]));
    assert_eq!(empty["page"]["model"], Value::Null);
    req["selection"] = json!({"kind":"leaf","leafId":"foreign"});
    code(&req, "leaf_not_found");
}
#[test]
fn rejects_inactive_cycles_duplicates_malformed_and_duplicate_extension_keys() {
    let mut req = request();
    req["entries"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"future","id":"cycle","parentId":"cycle","timestamp":"synthetic"}));
    code(&req, "cyclic_history");
    req["entries"].as_array_mut().unwrap().pop();
    let duplicate = req["entries"][0].clone();
    req["entries"].as_array_mut().unwrap().push(duplicate);
    code(&req, "duplicate_entry");
    req["entries"].as_array_mut().unwrap().pop();
    req["entries"][0]["parentId"] = json!(1);
    code(&req, "invalid_entry");
    let raw = request()
        .to_string()
        .replacen("\"opaque\":[", "\"opaque\":null,\"opaque\":[", 1);
    assert_eq!(
        serde_json::from_str::<Value>(&handle(raw.as_bytes())).unwrap()["code"],
        "invalid_wire"
    );
    let raw =
        request()
            .to_string()
            .replacen("\"opaque\":[", "\"opaque\":null,\"\\u006fpaque\":[", 1);
    assert_eq!(
        serde_json::from_str::<Value>(&handle(raw.as_bytes())).unwrap()["code"],
        "invalid_wire"
    );
    assert_eq!(
        serde_json::from_str::<Value>(&handle(&[0xff])).unwrap()["code"],
        "invalid_wire"
    );
    let unsafe_number =
        request()
            .to_string()
            .replacen("\"opaque\":[", "\"opaque\":[9007199254740993,", 1);
    assert_eq!(
        serde_json::from_str::<Value>(&handle(unsafe_number.as_bytes())).unwrap()["code"],
        "invalid_wire"
    );
}
#[test]
fn input_entry_and_output_bounds_no_truncated_success() {
    assert_eq!(
        serde_json::from_str::<Value>(&handle(&vec![b'x'; MAX_INPUT_BYTES + 1])).unwrap()["code"],
        "input_too_large"
    );
    let mut req = request();
    req["entries"][0]["message"]["content"][0]["text"] = json!("x".repeat(256 * 1024));
    code(&req, "entry_limit");
    req = request();
    let entries=(0..10).map(|i|json!({"type":"message","id":format!("e{i}"),"parentId":if i==0{Value::Null}else{json!(format!("e{}",i-1))},"timestamp":"synthetic","message":{"role":"user","content":"x".repeat(220*1024)}})).collect::<Vec<_>>();
    req["entries"] = json!(entries);
    req["selection"] = json!({"kind":"latest"});
    req["tail"] = json!(10);
    code(&req, "output_too_large");
}
#[test]
fn actual_stdin_cli_never_accepts_path_argument() {
    let binary = env!("CARGO_BIN_EXE_session-history");
    let mut child = Command::new(binary)
        .arg("--history-page-v1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&request()).unwrap())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap(),
        ask(&request())
    );
    // No named input or path argument is accepted.
    let refusal = Command::new(binary)
        .args(["--history-page-v1", "/not-a-real-fixture"])
        .output()
        .unwrap();
    assert_eq!(refusal.status.code(), Some(2));
    assert!(refusal.stdout.is_empty());
}
