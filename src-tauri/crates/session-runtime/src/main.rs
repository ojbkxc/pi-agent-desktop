//! Fixed synthetic persisted run rehearsal: no paths/commands from clients.
fn main() {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    #[cfg(all(feature = "synthetic-http", target_os = "linux"))]
    if args == ["--synthetic-owned-provider-run"] {
        match session_runtime::provider_http::run_synthetic_owned_provider_run() {
            Ok(report) => println!("{report}"),
            Err(code) => {
                println!("{}", serde_json::json!({"status":"rejected","code":code}));
                std::process::exit(1);
            }
        }
        return;
    }
    #[cfg(feature = "synthetic-http")]
    if args == ["--synthetic-provider-http"] {
        match session_runtime::provider_http::run_synthetic_provider_http() {
            Ok(report) => println!("{report}"),
            Err(code) => {
                println!("{}", serde_json::json!({"status":"rejected","code":code}));
                std::process::exit(1);
            }
        }
        return;
    }
    if args == ["--synthetic-queue-transport"] {
        std::process::exit(session_runtime::run_synthetic_queue_transport());
    }
    if args == ["--synthetic-queue-custody"] {
        match session_runtime::queue_custody::run_synthetic_queue_custody() {
            Ok(projection) => println!(
                "{}",
                serde_json::json!({"status":"verified","projection":projection,"temporaryStoreRemoved":true,"executionAuthorized":false})
            ),
            Err(code) => {
                println!("{}", serde_json::json!({"status":"rejected","code":code}));
                std::process::exit(1);
            }
        }
        return;
    }
    if args == ["--synthetic-provider-stream"] {
        // Fixed fixture, no stdin/path/provider selection or actual HTTP.
        let fixture = include_bytes!("../tests/fixtures/provider-step-v1.sse");
        let report = |bytes: &[u8]| {
            let mut events = Vec::new();
            let step = session_runtime::provider_stream::decode_chat_completion(
                std::io::Cursor::new(bytes),
                || false,
                |event| events.push(event),
            );
            serde_json::json!({"events":events,"step":step})
        };
        let partial = fixture
            .strip_suffix(b"data: [DONE]\n\n")
            .expect("fixture terminal");
        println!(
            "{}",
            serde_json::json!({
                "schemaVersion":1,"complete":report(fixture),"truncated":report(partial),
                "executionAuthorized":false
            })
        );
        return;
    }
    if args == ["--synthetic-run-transport"] {
        std::process::exit(session_runtime::run_synthetic_transport());
    }
    if args != ["--synthetic-run-lifecycle"] {
        std::process::exit(2);
    }
    match session_runtime::run_synthetic_fixture() {
        Ok(projection) => println!(
            "{}",
            serde_json::json!({"status":"verified","projection":projection,"temporaryStoreRemoved":true,"executionAuthorized":false})
        ),
        Err(code) => {
            println!("{}", serde_json::json!({"status":"rejected","code":code}));
            std::process::exit(1);
        }
    }
}
