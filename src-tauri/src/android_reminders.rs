//! Android owns delivery through AlarmManager, independently of the WebView/Rust poller.
use crate::{db::DbPath, Db};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::sync::mpsc::{sync_channel, Receiver};
use tauri::{
    plugin::{Builder, PluginHandle, TauriPlugin},
    AppHandle, Manager,
};

struct ReminderHandle(PluginHandle<tauri::Wry>);

/// 注册 Android 原生提醒插件，并把句柄存入应用状态供后续调度调用。
pub fn init() -> TauriPlugin<tauri::Wry> {
    Builder::new("reminders")
        .setup(|app, api| {
            let handle = api.register_android_plugin("cn.peoples.todo", "ReminderPlugin")?;
            app.manage(ReminderHandle(handle));
            Ok(())
        })
        .build()
}

/// 等待应用数据库锁释放后通知 Android 重读已提交数据库，返回原生调度状态。
/// 该等待避免提交钩子触发时 SQLite 写锁尚未释放就让原生侧读库。
fn refresh(app: &AppHandle) -> Result<Value, String> {
    // The commit hook runs before SQLite releases its writer lock. Wait for the
    // caller's DB guard to drop before asking Android to read the committed file.
    {
        let db = app.state::<Db>();
        drop(db.0.lock().unwrap_or_else(|error| error.into_inner()));
    }
    let path = app.state::<DbPath>().0.to_string_lossy().into_owned();
    app.state::<ReminderHandle>()
        .0
        .run_mobile_plugin("refresh", json!({ "dbPath": path }))
        .map_err(|error| error.to_string())
}

/// 安装不否决事务的提交钩子，用容量为一的通道通知后台线程刷新提醒，并触发初始刷新。
pub fn install(connection: &Connection, app: AppHandle) {
    let (sender, receiver) = sync_channel(1);
    let initial = sender.clone();
    // 提交回调只投递刷新信号，不等待原生调度，以免延长 SQLite 写锁持有时间。
    connection.commit_hook(Some(move || {
        let _ = sender.try_send(());
        false // Never veto or change an application transaction.
    }));
    // 专用线程等待并合并提交信号，避免在提交钩子内直接重读仍被锁住的数据库。
    std::thread::spawn(move || worker(app, receiver));
    let _ = initial.try_send(());
}

/// 接收并合并连续提交通知，再调用原生刷新；记录刷新错误，通道断开后结束线程。
fn worker(app: AppHandle, receiver: Receiver<()>) {
    while receiver.recv().is_ok() {
        // Coalesce bursts of edits/imports; the native receiver always rereads SQLite.
        while receiver.try_recv().is_ok() {}
        if let Err(error) = refresh(&app) {
            eprintln!("[reminders] Android scheduling failed: {error}");
        }
    }
}

/// 在线程池中刷新原生提醒计划并返回当前状态，避免数据库等待阻塞异步执行线程。
#[tauri::command]
pub async fn android_reminder_status(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || refresh(&app))
        .await
        .map_err(|error| error.to_string())?
}

/// 在线程池中请求 Android 原生精确闹钟权限流程，并返回原生结果或调用错误。
#[tauri::command]
pub async fn android_reminder_request_exact(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<ReminderHandle>()
            .0
            .run_mobile_plugin("requestExact", json!({}))
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}
