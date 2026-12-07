#[cfg(desktop)]
pub mod agent;
#[cfg(target_os = "android")]
mod android_reminders;
#[cfg(desktop)]
mod capture;
#[cfg(desktop)]
mod capture_instances;
mod commands;
mod completion;
mod db;
mod models;
#[cfg(windows)]
mod notification_binding;
#[cfg(windows)]
mod notifications;
#[cfg(not(target_os = "android"))]
mod reminders;
mod repeat;
mod repository;
mod snapshot;
mod sync;
#[cfg(windows)]
mod tray;
mod updater;

use std::sync::Mutex;
use tauri::Manager;
#[cfg(desktop)]
use tauri::{PhysicalSize, WebviewUrl, WebviewWindowBuilder};

pub struct Db(pub Mutex<rusqlite::Connection>);

/// 初始化数据库、共享状态、平台插件与后台任务，注册前端命令并运行 Tauri 事件循环。
/// 桌面端同时设置单实例激活、捕获窗口和快捷键；必要初始化或事件循环运行失败时终止启动。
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
                // 仅在全局快捷键按下时唤起捕获窗口。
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
        // 初始化期间创建数据目录和连接，再注册窗口、后台服务所需的共享状态。
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let path = dir.join("peoples-todo.db");
            let files = db::files_dir(&path);
            std::fs::create_dir_all(&files)?;

            let connection = db::open(&path)?;
            app.manage(Db(Mutex::new(connection)));
            app.manage(sync::SyncLock::default());
            app.manage(updater::UpdaterState::default());
            app.manage(db::DbPath(path));
            app.manage(db::FilesDir(files));
            #[cfg(windows)]
            tray::install(app.handle())?;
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
            #[cfg(windows)]
            notification_binding::spawn_connection_worker(app.handle().clone());
            #[cfg(windows)]
            notifications::spawn_delivery_worker(app.handle().clone());
            // 后台同步：默认 5 分钟一轮，按设置动态调整（未配置时自动跳过）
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
        // 桌面主窗口请求关闭时，Windows 隐藏到托盘，其他桌面平台直接退出。
        .on_window_event(|_window, _event| {
            #[cfg(desktop)]
            {
                let (window, event) = (_window, _event);
                // 非 Windows 桌面端关闭主窗口即退出，避免隐藏捕获窗继续占锁、占快捷键。
                if window.label() == "main" {
                    match event {
                        tauri::WindowEvent::CloseRequested { api, .. } => {
                            api.prevent_close();
                            #[cfg(windows)]
                            let _ = window.hide();
                            #[cfg(not(windows))]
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
            #[cfg(windows)]
            notification_binding::notifications_get,
            #[cfg(windows)]
            notification_binding::notifications_set_enabled,
            #[cfg(windows)]
            notification_binding::notifications_binding_start,
            #[cfg(windows)]
            notification_binding::notifications_binding_poll,
            #[cfg(windows)]
            notification_binding::notifications_binding_cancel,
            #[cfg(windows)]
            notification_binding::notifications_binding_verify,
            #[cfg(windows)]
            notification_binding::notifications_channel_save,
            #[cfg(windows)]
            notification_binding::notifications_clear,
            #[cfg(windows)]
            notification_binding::notifications_test,
            #[cfg(windows)]
            notification_binding::notifications_check,
            sync::sync_now_db,
            sync::sync_test_db,
            updater::update_check,
            updater::update_download,
            updater::update_cancel_download,
            updater::update_install,
            commands::snapshot_export,
            commands::snapshot_import,
            commands::open_data_dir,
            #[cfg(target_os = "android")]
            android_reminders::android_reminder_status,
            #[cfg(target_os = "android")]
            android_reminders::android_reminder_request_exact,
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
