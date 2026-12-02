//! Console entry point: stdout is reserved for MCP JSON-RPC messages.
#[cfg(desktop)]
fn main() {
    if let Err(error) = peoples_todo_lib::agent::run(std::env::args().skip(1)) {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

#[cfg(not(desktop))]
fn main() {}
