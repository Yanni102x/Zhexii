#[cfg(desktop)]
pub mod agent;
#[cfg(desktop)]
mod capture;
#[cfg(desktop)]
mod capture_instances;
mod commands;
mod completion;
mod db;
mod models;
#[cfg(not(target_os = "android"))]
mod reminders;
#[cfg(target_os = "android")]
mod android_reminders;
mod repeat;
mod sync;

use std::sync::Mutex;
use tauri::Manager;
#[cfg(desktop)]
use tauri::{PhysicalSize, WebviewUrl, WebviewWindowBuilder};

pub struct Db(pub Mutex<rusqlite::Connection>);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = builder.plugin(android_reminders::init());
    #[cfg(desktop)]
    let builder = builder
        // 必须最先注册，避免第二个进程打开数据库、重复注册全局快捷键。
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            let app = app.clone();
            let dispatcher = app.clone();
            // 窗口可能已经关闭；不能把请求交给一个只剩隐藏捕获窗的进程。
            let _ = dispatcher.run_on_main_thread(move || {
                let window = if let Some(window) = app.get_webview_window("main") {
                    Some(window)
                } else {
                    app.config()
                        .app
                        .windows
                        .iter()
                        .find(|config| config.label == "main")
                        .and_then(|config| WebviewWindowBuilder::from_config(&app, config).ok())
                        .and_then(|builder| builder.build().ok())
                };
                if let Some(window) = window {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            });
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        capture::show(app);
                    }
                })
                .build(),
        );
    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let path = dir.join("peoples-todo.db");
            let files = db::files_dir(&path);
            std::fs::create_dir_all(&files)?;

            let connection = db::open(&path)?;
            app.manage(Db(Mutex::new(connection)));
            app.manage(sync::SyncLock::default());
            app.manage(db::DbPath(path));
            app.manage(db::FilesDir(files));
            #[cfg(target_os = "android")]
            {
                let state = app.state::<Db>();
                let connection = state.0.lock().unwrap_or_else(|error| error.into_inner());
                android_reminders::install(&connection, app.handle().clone());
            }
            #[cfg(desktop)]
            {
                app.manage(capture::CurrentShortcut::default());

                // 按屏幕尺寸自适应窗口：全程用物理像素计算。
                // setup 阶段 monitor.scale_factor() 在 Windows 上可能还是 1.0，
                // 拿它做 logical→physical 换算会把窗口撑到比屏幕还大。
                if let Some(win) = app.get_webview_window("main") {
                    if let Ok(Some(monitor)) = win.current_monitor() {
                        let scale = win.scale_factor().unwrap_or(1.0).max(1.0);
                        let screen = monitor.size();
                        let width =
                            (screen.width as f64 * 0.84).clamp(880.0 * scale, 1440.0 * scale);
                        let height =
                            (screen.height as f64 * 0.86).clamp(560.0 * scale, 920.0 * scale);
                        let _ = win.set_size(PhysicalSize::new(width as u32, height as u32));
                        let _ = win.center();
                    }
                }

                // 捕获窗放在 setup 里建：配置里声明的窗口会在 setup 之前创建，
                // 两个 webview 同时调 bootstrap 会撞上「Db 还没 manage」。
                if let Err(e) = WebviewWindowBuilder::new(
                    app.handle(),
                    capture::WINDOW_LABEL,
                    WebviewUrl::App("index.html".into()),
                )
                .title("快速捕获")
                .inner_size(640.0, 190.0)
                .resizable(false)
                .decorations(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .visible(false)
                .center()
                .build()
                {
                    eprintln!("[capture] 创建捕获窗失败：{e}");
                }

                // 全局捕获快捷键（配置里关掉时不注册）
                let capture_cfg = {
                    let state = app.state::<Db>();
                    let conn = state.0.lock().unwrap_or_else(|e| e.into_inner());
                    capture::configured(&conn)
                };
                // 非默认组合注册失败时回退默认组合；实际生效状态由 capture_info 核验。
                if capture_cfg.1 {
                    let wanted = capture_cfg.0.clone();
                    let outcome = match capture::apply(app.handle(), &wanted, true) {
                        Ok(()) => Ok(()),
                        Err(first) if wanted != capture::DEFAULT_COMBO => {
                            match capture::apply(app.handle(), capture::DEFAULT_COMBO, true) {
                                Ok(()) => Err(format!(
                                    "{first}；当前已改用 {}，可在设置 → 快捷键里更改",
                                    capture::DEFAULT_COMBO
                                )),
                                Err(second) => Err(format!("{first}；{second}")),
                            }
                        }
                        Err(e) => Err(e),
                    };
                    let message = match outcome {
                        Ok(()) => String::new(),
                        Err(e) => e,
                    };
                    {
                        let state = app.state::<Db>();
                        let conn = state.0.lock().unwrap_or_else(|e| e.into_inner());
                        let _ = capture::set_last_error(&conn, &message);
                    }
                    if !message.is_empty() {
                        eprintln!("[capture] {message}");
                    }
                }
                // 回退成功或已有注册时，保存实际组合并清理不再成立的错误。
                if let Err(error) = capture::capture_info(app.state::<Db>(), app.handle().clone()) {
                    eprintln!("[capture] 无法核对快捷键状态：{error}");
                }
                capture::spawn_registration_retry(app.handle().clone());
            }

            // Android delegates delivery to its OS receiver; other platforms keep polling.
            #[cfg(not(target_os = "android"))]
            reminders::spawn(app.handle().clone());
            // 后台同步：5 分钟一轮（未配置时自动跳过）
            sync::spawn(app.handle().clone());
            #[cfg(desktop)]
            agent::watch_external_changes(app.handle().clone());

            // 初始化完成后再显示，避免用户在 setup 尚未结束时关闭主窗。
            #[cfg(desktop)]
            if let Some(window) = app.get_webview_window("main") {
                window.show()?;
                let _ = window.set_focus();
            }
            Ok(())
        })
        .on_window_event(|_window, _event| {
            #[cfg(desktop)]
            {
                let (window, event) = (_window, _event);
                // 隐藏的快速捕获窗不应让关闭主窗口后的应用继续占锁、占快捷键。
                if window.label() == "main" {
                    match event {
                        tauri::WindowEvent::CloseRequested { api, .. } => {
                            api.prevent_close();
                            window.app_handle().exit(0);
                        }
                        tauri::WindowEvent::Destroyed => window.app_handle().exit(0),
                        _ => {}
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::bootstrap,
            commands::task_put,
            commands::tasks_put,
            commands::task_set_completed,
            commands::task_delete,
            commands::task_restore,
            commands::list_put,
            commands::list_delete,
            commands::list_restore,
            commands::group_put,
            commands::group_delete,
            commands::steps_replace,
            commands::attachment_add,
            commands::attachment_delete,
            commands::attachment_open,
            commands::attachment_reveal,
            commands::settings_put,
            sync::sync_now_db,
            sync::sync_test_db,
            commands::snapshot_export,
            commands::snapshot_import,
            commands::open_data_dir,
            commands::new_uuid,
            #[cfg(target_os = "android")]
            android_reminders::android_reminder_status,
            #[cfg(target_os = "android")]
            android_reminders::android_reminder_request_exact,
            #[cfg(desktop)]
            capture::capture_open,
            #[cfg(desktop)]
            capture::capture_hide,
            #[cfg(desktop)]
            capture::capture_create,
            #[cfg(desktop)]
            capture::capture_config,
            #[cfg(desktop)]
            capture::capture_info,
        ])
        .run(tauri::generate_context!())
        .expect("褶隙启动失败");
}
