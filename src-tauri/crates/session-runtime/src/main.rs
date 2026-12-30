//! Fixed synthetic persisted run rehearsal: no paths/commands from clients.
fn main() {
    if std::env::args_os().skip(1).collect::<Vec<_>>() != ["--synthetic-run-lifecycle"] {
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
