//! Fixed synthetic test peer; not part of shipped runtime.
use std::{io, process::ExitCode};
fn main() -> ExitCode {
    if std::env::args_os().count() != 1 {
        return ExitCode::FAILURE;
    }
    let stdin = io::stdin();
    let stdout = io::stdout();
    if language_service::synthetic_stdio::run(stdin.lock(), stdout.lock()).is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
