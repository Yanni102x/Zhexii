// Release 构建不弹控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// 启动库中的 Tauri 应用入口，交由统一初始化流程配置各平台功能。
fn main() {
    peoples_todo_lib::run()
}
