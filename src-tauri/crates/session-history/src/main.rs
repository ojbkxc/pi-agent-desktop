//! Isolated bounded stdin/stdout ABI. No paths, HOME, network or SDK.
use std::io::{self, Read, Write};
fn main() {
    if std::env::args_os().skip(1).collect::<Vec<_>>() != ["--history-page-v1"] {
        std::process::exit(2);
    }
    let mut raw = Vec::new();
    if io::stdin()
        .lock()
        .take((session_history::MAX_INPUT_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .is_err()
    {
        std::process::exit(2);
    }
    let reply = session_history::handle(&raw);
    if writeln!(io::stdout().lock(), "{reply}").is_err() {
        std::process::exit(2);
    }
}
