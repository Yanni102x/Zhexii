use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

/// 查找主窗口，缺失时按配置重建，然后尽力取消最小化、显示并聚焦窗口。
fn open_main(app: &AppHandle) {
    let window = app.get_webview_window("main").or_else(|| {
        app.config()
            .app
            .windows
            .iter()
            .find(|config| config.label == "main")
            .and_then(|config| tauri::WebviewWindowBuilder::from_config(app, config).ok())
            .and_then(|builder| builder.build().ok())
    });
    if let Some(window) = window {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 安装托盘图标与打开、退出菜单，绑定左键抬起显示主窗口的事件，构建失败时返回错误。
pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "打开褶隙", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出褶隙", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut builder = TrayIconBuilder::new()
        .tooltip("褶隙 · 提醒正在后台运行")
        .menu(&menu)
        .show_menu_on_left_click(false)
        // 托盘左键抬起时恢复主窗口，双击等其他事件不在此触发打开。
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                open_main(tray.app_handle());
            }
        })
        // 将菜单选择分派为恢复主窗口或退出整个应用。
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => open_main(app),
            "quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}
