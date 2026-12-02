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

pub fn init() -> TauriPlugin<tauri::Wry> {
    Builder::new("reminders")
        .setup(|app, api| {
            let handle = api.register_android_plugin("cn.peoples.todo", "ReminderPlugin")?;
            app.manage(ReminderHandle(handle));
            Ok(())
        })
        .build()
}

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

pub fn install(connection: &Connection, app: AppHandle) {
    let (sender, receiver) = sync_channel(1);
    let initial = sender.clone();
    connection.commit_hook(Some(move || {
        let _ = sender.try_send(());
        false // Never veto or change an application transaction.
    }));
    std::thread::spawn(move || worker(app, receiver));
    let _ = initial.try_send(());
}

fn worker(app: AppHandle, receiver: Receiver<()>) {
    while receiver.recv().is_ok() {
        // Coalesce bursts of edits/imports; the native receiver always rereads SQLite.
        while receiver.try_recv().is_ok() {}
        if let Err(error) = refresh(&app) {
            eprintln!("[reminders] Android scheduling failed: {error}");
        }
    }
}

#[tauri::command]
pub async fn android_reminder_status(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || refresh(&app))
        .await
        .map_err(|error| error.to_string())?
}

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
