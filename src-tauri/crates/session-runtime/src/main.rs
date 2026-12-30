//! Fixed synthetic persisted run rehearsal: no paths/commands from clients.
fn main() {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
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
