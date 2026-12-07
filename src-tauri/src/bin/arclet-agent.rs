//! Console entry point: stdout is reserved for MCP JSON-RPC messages.
/// 在桌面端将命令行参数交给 Agent 入口，失败时写入标准错误并以状态码 1 退出。
#[cfg(desktop)]
fn main() {
    if let Err(error) = peoples_todo_lib::agent::run(std::env::args().skip(1)) {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

/// 非桌面端保留空入口，不启动仅供桌面使用的 Agent。
#[cfg(not(desktop))]
fn main() {}
