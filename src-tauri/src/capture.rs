//! 快速捕获窗：全局快捷键唤起 → 粘一段文本 → 回车变任务。
//! 窗口常驻但默认隐藏，快捷键只负责 show + focus。

use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

use crate::{models::Task, Db};

pub const DEFAULT_COMBO: &str = "Ctrl+Alt+N";
pub const WINDOW_LABEL: &str = "capture";

/// 首项是当前组合；注销失败的其他组合也必须保留，以便后续重试清理。
#[derive(Default)]
pub struct CurrentShortcut(pub Mutex<Vec<Shortcut>>);

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureInfo {
    pub combo: String,
    pub enabled: bool,
    pub registered: bool,
    pub error: String,
    pub notice: String,
    pub other_instances: usize,
}

/// is_registered 只表示本应用拥有该组合，不查询其他进程的占用情况。
trait ShortcutRegistrar {
    /// 查询指定组合是否由本应用持有，不据此判断其他进程是否占用。
    fn is_registered(&self, shortcut: Shortcut) -> bool;
    /// 为本应用注册组合，无法注册时返回错误；调用方还需核验实际持有状态。
    fn register(&mut self, shortcut: Shortcut) -> Result<(), String>;
    /// 释放本应用注册的组合并报告错误，调用方需核验注册是否确已解除。
    fn unregister(&mut self, shortcut: Shortcut) -> Result<(), String>;
}

struct AppRegistrar<'a>(&'a AppHandle);

impl ShortcutRegistrar for AppRegistrar<'_> {
    /// 从 Tauri 快捷键插件查询本应用对组合的实际持有状态。
    fn is_registered(&self, shortcut: Shortcut) -> bool {
        self.0.global_shortcut().is_registered(shortcut)
    }

    /// 委托 Tauri 插件注册全局组合，并将插件错误转为字符串。
    fn register(&mut self, shortcut: Shortcut) -> Result<(), String> {
        self.0
            .global_shortcut()
            .register(shortcut)
            .map_err(|e| e.to_string())
    }

    /// 委托 Tauri 插件注销全局组合，并将插件错误转为字符串。
    fn unregister(&mut self, shortcut: Shortcut) -> Result<(), String> {
        self.0
            .global_shortcut()
            .unregister(shortcut)
            .map_err(|e| e.to_string())
    }
}

/// 读取单项捕获设置；记录不存在或查询失败时返回 None。
fn setting(conn: &rusqlite::Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| {
        r.get(0)
    })
    .ok()
}

/// 读取捕获快捷键与开关，缺失时使用默认组合并启用，只有 off 表示关闭。
pub fn configured(conn: &rusqlite::Connection) -> (String, bool) {
    let combo = setting(conn, "capture.shortcut").unwrap_or_else(|| DEFAULT_COMBO.to_string());
    let enabled = setting(conn, "capture.enabled")
        .map(|v| v != "off")
        .unwrap_or(true);
    (combo, enabled)
}

/// 从持有列表剔除注册器已确认不再由本应用持有的组合。
fn retain_registered(registrar: &impl ShortcutRegistrar, held: &mut Vec<Shortcut>) {
    held.retain(|shortcut| registrar.is_registered(*shortcut));
}

/// 将注册错误归纳为组合被占用或暂不可用的中文提示。
fn registration_error(combo: &str, error: &str) -> String {
    if error.contains("already registered")
        || error.contains("AlreadyRegistered")
        || error.contains("occupied")
    {
        format!("「{combo}」目前由另一个进程占用，释放后会自动重试")
    } else {
        format!("「{combo}」暂时无法启用，请重新设置快捷键")
    }
}

/// 若仍持有组合，生成沿用首个旧快捷键的补充提示。
fn retained_note(held: &[Shortcut]) -> String {
    held.first()
        .map(|shortcut| format!("；已沿用原来的「{}」", shortcut.into_string()))
        .unwrap_or_default()
}

/// 注销组合后再次核验本应用已释放，避免插件返回成功却仍残留注册。
fn unregister_checked(
    registrar: &mut impl ShortcutRegistrar,
    shortcut: Shortcut,
) -> Result<(), String> {
    registrar.unregister(shortcut)?;
    if registrar.is_registered(shortcut) {
        Err("注销后仍显示由本应用注册".into())
    } else {
        Ok(())
    }
}

/// 只修改本应用的注册状态；整个转换期间保留每一把实际持有的键。
fn apply_with(
    registrar: &mut impl ShortcutRegistrar,
    held: &mut Vec<Shortcut>,
    combo: &str,
    enabled: bool,
) -> Result<(), String> {
    retain_registered(registrar, held);
    if !enabled {
        let mut errors = Vec::new();
        for shortcut in held.clone() {
            if let Err(error) = unregister_checked(registrar, shortcut) {
                errors.push(format!("无法注销「{}」（{error}）", shortcut.into_string()));
            }
            retain_registered(registrar, held);
        }
        return if errors.is_empty() {
            Ok(())
        } else {
            Err(format!("{}{}", errors.join("；"), retained_note(held)))
        };
    }

    let shortcut: Shortcut = combo
        .parse()
        .map_err(|_| format!("无法识别的快捷键：{combo}{}", retained_note(held)))?;
    let newly_registered = !registrar.is_registered(shortcut);
    if newly_registered {
        if let Err(error) = registrar.register(shortcut) {
            return Err(format!(
                "{}{}",
                registration_error(combo, &error),
                retained_note(held)
            ));
        }
        if !registrar.is_registered(shortcut) {
            return Err(format!(
                "未能确认本应用已注册「{combo}」{}",
                retained_note(held)
            ));
        }
    }
    if !held.iter().any(|old| old.id() == shortcut.id()) {
        held.push(shortcut);
    }

    for old in held.clone() {
        if old.id() == shortcut.id() {
            continue;
        }
        if let Err(error) = unregister_checked(registrar, old) {
            // 换绑失败时尽量撤回新键；撤回也失败时，不能丢掉任何持有记录。
            let mut message = format!("无法注销原来的「{}」（{error}）", old.into_string());
            if newly_registered {
                if let Err(rollback_error) = unregister_checked(registrar, shortcut) {
                    message.push_str(&format!(
                        "；新快捷键「{combo}」也未能撤销（{rollback_error}）"
                    ));
                }
            }
            retain_registered(registrar, held);
            message.push_str(&retained_note(held));
            return Err(message);
        }
        retain_registered(registrar, held);
    }
    Ok(())
}

/// 注册（或换绑）全局快捷键；同键幂等，新键失败时保持旧键。
pub fn apply(app: &AppHandle, combo: &str, enabled: bool) -> Result<(), String> {
    let holder = app.state::<CurrentShortcut>();
    let mut held = holder.0.lock().unwrap_or_else(|e| e.into_inner());
    apply_with(&mut AppRegistrar(app), &mut held, combo, enabled)
}

/// 仅在错误文本发生变化时保存捕获错误，避免重复写入同一设置。
pub fn set_last_error(conn: &rusqlite::Connection, message: &str) -> rusqlite::Result<()> {
    if setting(conn, "capture.lastError").as_deref() == Some(message) {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('capture.lastError', ?1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        rusqlite::params![message],
    )?;
    Ok(())
}

/// 三项一并提交，避免保存失败时留下半套配置。
fn save_configuration(
    conn: &rusqlite::Connection,
    combo: &str,
    enabled: bool,
) -> rusqlite::Result<()> {
    if setting(conn, "capture.shortcut").as_deref() == Some(combo)
        && setting(conn, "capture.enabled").as_deref() == Some(if enabled { "on" } else { "off" })
        && setting(conn, "capture.lastError")
            .as_deref()
            .unwrap_or_default()
            .is_empty()
    {
        return Ok(());
    }
    let transaction = conn.unchecked_transaction()?;
    for (key, value) in [
        ("capture.shortcut", combo),
        ("capture.enabled", if enabled { "on" } else { "off" }),
    ] {
        transaction.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            rusqlite::params![key, value],
        )?;
    }
    set_last_error(&transaction, "")?;
    transaction.commit()
}

/// 核对真实持有列表，若已有组合则保存实际生效配置并清除旧错误，否则返回请求状态。
fn info_with(
    conn: &rusqlite::Connection,
    registrar: &impl ShortcutRegistrar,
    held: &mut Vec<Shortcut>,
) -> Result<CaptureInfo, String> {
    retain_registered(registrar, held);
    let (combo, enabled) = configured(conn);
    if let Some(shortcut) = held.first() {
        // 尽量沿用用户的原字符串；回退到其他组合时则保存真正生效的组合。
        let combo = if combo
            .parse::<Shortcut>()
            .is_ok_and(|configured| configured.id() == shortcut.id())
        {
            combo
        } else {
            shortcut.into_string()
        };
        save_configuration(conn, &combo, true).map_err(|e| e.to_string())?;
        Ok(CaptureInfo {
            combo,
            enabled: true,
            registered: true,
            error: String::new(),
            notice: String::new(),
            other_instances: 0,
        })
    } else {
        Ok(CaptureInfo {
            combo: combo.clone(),
            enabled,
            registered: false,
            error: if enabled {
                let error = setting(conn, "capture.lastError").unwrap_or_default();
                if error.contains("HotKey") || error.contains("already registered") {
                    registration_error(&combo, &error)
                } else {
                    error
                }
            } else {
                String::new()
            },
            notice: String::new(),
            other_instances: 0,
        })
    }
}

/// 先切换快捷键注册再保存成功配置；失败时单独记录错误，成功后回读实际持有状态。
fn configure_with(
    conn: &rusqlite::Connection,
    registrar: &mut impl ShortcutRegistrar,
    held: &mut Vec<Shortcut>,
    combo: &str,
    enabled: bool,
) -> Result<CaptureInfo, String> {
    let result = apply_with(registrar, held, combo, enabled)
        .and_then(|()| save_configuration(conn, combo, enabled).map_err(|e| e.to_string()));
    if let Err(message) = result {
        set_last_error(conn, &message)
            .map_err(|e| format!("{message}；无法保存快捷键错误：{e}"))?;
        return Err(message);
    }
    info_with(conn, registrar, held)
}

/// 将已有捕获窗口居中、显示并聚焦，随后通知前端准备输入；窗口操作失败时忽略。
pub fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.center();
        let _ = window.show();
        let _ = window.set_focus();
        let _ = window.emit("pt:capture-show", ());
    }
}

/// 隐藏捕获窗口，并在主窗口存在时将焦点交还主窗口。
pub fn hide(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.hide();
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.set_focus();
    }
}

/// 响应前端命令，隐藏快速捕获窗口并尝试恢复主窗口焦点。
#[tauri::command]
pub fn capture_hide(app: AppHandle) {
    hide(&app);
}

/// 按 ID 回读完整捕获任务，包含已删除记录，供幂等校验保留原始元数据。
fn captured_task(conn: &Connection, id: &str) -> rusqlite::Result<Option<Task>> {
    conn.query_row("SELECT * FROM tasks WHERE id = ?1", [id], |row| {
        Ok(Task {
            id: row.get("id")?,
            list_id: row.get("list_id")?,
            title: row.get("title")?,
            note: row.get("note")?,
            is_important: row.get("is_important")?,
            due_date: row.get("due_date")?,
            reminder_at: row.get("reminder_at")?,
            repeat_rule: row.get("repeat_rule")?,
            my_day_date: row.get("my_day_date")?,
            my_day_order: row.get("my_day_order")?,
            completed_at: row.get("completed_at")?,
            series_id: row.get("series_id")?,
            sort_order: row.get("sort_order")?,
            flag_source: row.get("flag_source")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
            deleted_at: row.get("deleted_at")?,
        })
    })
    .optional()
}

/// 排序、幂等检查和写入共用事务，避免不同进程基于过期列表分配位置。
fn create_captured_task(
    conn: &mut Connection,
    id: &str,
    list_id: &str,
    text: &str,
    my_day: bool,
) -> Result<Task, String> {
    let (title, note) = text.split_once('\n').unwrap_or((text, ""));
    let (title, note) = (title.trim(), note.trim());
    if id.trim().is_empty() {
        return Err("任务 ID 不能为空".into());
    }
    if title.is_empty() {
        return Err("任务标题不能为空".into());
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let valid_list: bool = tx
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM lists WHERE id = ?1 AND deleted_at IS NULL)",
            [list_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !valid_list {
        return Err("目标清单不存在或已删除，请重新选择清单".into());
    }
    let task = if let Some(task) = captured_task(&tx, id).map_err(|e| e.to_string())? {
        // 比较原始捕获载荷，不重置已有任务的时间、排序或其他字段。
        if task.list_id != list_id
            || task.title != title
            || task.note != note
            || task.my_day_date.is_some() != my_day
        {
            return Err("任务 ID 已用于其他内容，请重新捕获".into());
        }
        task
    } else {
        let now = chrono::Utc::now();
        let my_day_date = my_day.then(|| {
            now.with_timezone(&chrono::Local)
                .format("%Y-%m-%d")
                .to_string()
        });
        let now = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let sort_order = tx
            .query_row(
                "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM tasks WHERE list_id = ?1",
                [list_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let my_day_order = if let Some(date) = &my_day_date {
            tx.query_row(
                "SELECT COALESCE(MAX(my_day_order), 0) + 1 FROM tasks WHERE my_day_date = ?1",
                [date],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?
        } else {
            0.0
        };
        let task = Task {
            id: id.into(),
            list_id: list_id.into(),
            title: title.into(),
            note: note.into(),
            is_important: false,
            due_date: None,
            reminder_at: None,
            repeat_rule: None,
            my_day_date,
            my_day_order,
            completed_at: None,
            series_id: None,
            sort_order,
            flag_source: None,
            created_at: now.clone(),
            updated_at: now,
            deleted_at: None,
        };
        crate::repository::upsert_task(&tx, &task).map_err(|e| e.to_string())?;
        captured_task(&tx, id)
            .map_err(|e| e.to_string())?
            .ok_or("未能确认快速捕获任务已保存")?
    };
    tx.commit().map_err(|e| e.to_string())?;
    Ok(task)
}

/// 提交成功后才通知窗口；通知失败不改变已保存的结果。
#[tauri::command]
pub fn capture_create(
    db: State<'_, Db>,
    app: AppHandle,
    id: String,
    list_id: String,
    text: String,
    my_day: bool,
) -> Result<crate::models::Task, String> {
    let task = {
        let mut conn = db.0.lock().unwrap_or_else(|e| e.into_inner());
        create_captured_task(&mut conn, &id, &list_id, &text, my_day)?
    };
    if let Err(error) = app.emit("pt:task-created", task.clone()) {
        eprintln!("[capture] 任务已保存，但通知窗口失败：{error}");
    }
    Ok(task)
}

/// 保存并立即生效；只有成功后才提交组合和开关，失败原因单独保存。
#[tauri::command]
pub fn capture_config(
    db: State<'_, Db>,
    app: AppHandle,
    combo: String,
    enabled: bool,
) -> Result<CaptureInfo, String> {
    let conn = db.0.lock().unwrap_or_else(|e| e.into_inner());
    let holder = app.state::<CurrentShortcut>();
    let mut held = holder.0.lock().unwrap_or_else(|e| e.into_inner());
    configure_with(&conn, &mut AppRegistrar(&app), &mut held, &combo, enabled)
}

/// 返回实际持有状态，清除不再成立的错误，并同步启动回退后的实际配置。
#[tauri::command]
pub fn capture_info(db: State<'_, Db>, app: AppHandle) -> Result<CaptureInfo, String> {
    let mut info = {
        let conn = db.0.lock().unwrap_or_else(|e| e.into_inner());
        let holder = app.state::<CurrentShortcut>();
        let mut held = holder.0.lock().unwrap_or_else(|e| e.into_inner());
        info_with(&conn, &AppRegistrar(&app), &mut held)?
    };
    if info.enabled && !info.registered {
        info = with_instance_notice(info, crate::capture_instances::other_instances().len());
    }
    Ok(info)
}

/// 未持有快捷键且检测到其他实例时，补充可能由旧窗口占用的提示并隐藏底层错误。
fn with_instance_notice(mut info: CaptureInfo, count: usize) -> CaptureInfo {
    info.other_instances = count;
    if count > 0 && info.enabled && !info.registered {
        info.notice = format!("检测到 {count} 个其他版本的待办窗口；「{}」可能由旧窗口提供。请退出旧窗口，本窗口会自动接管快捷键。", info.combo);
        info.error.clear();
    }
    info
}

/// 旧实例退出会释放系统快捷键；后台接管，无需用户反复开关或重启。
fn retry_with(
    conn: &rusqlite::Connection,
    registrar: &mut impl ShortcutRegistrar,
    held: &mut Vec<Shortcut>,
) -> Result<bool, String> {
    let (combo, enabled) = configured(conn);
    retain_registered(registrar, held);
    if !enabled || !held.is_empty() {
        return Ok(false);
    }
    // 已持有时完全不触碰注册器；未持有时失败也不会干扰其他程序。
    match apply_with(registrar, held, &combo, true) {
        Ok(()) => {
            save_configuration(conn, &combo, true).map_err(|error| error.to_string())?;
            Ok(true)
        }
        Err(error) => {
            set_last_error(conn, &error).map_err(|error| error.to_string())?;
            Ok(false)
        }
    }
}

/// 启动每三秒重试接管快捷键的后台线程，将注册操作调度到主线程。
/// 主线程仅尝试获取数据库与快捷键锁；调度或应答通道失效时结束线程。
pub fn spawn_registration_retry(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(3));
        let main_app = app.clone();
        let (done, wait) = std::sync::mpsc::channel();
        // 不在后台持有数据库锁再等待UI线程，避免状态查询与注册互相等待。
        if app
            .run_on_main_thread(move || {
                let changed = {
                    let db = main_app.state::<Db>();
                    let Ok(conn) = db.0.try_lock() else {
                        let _ = done.send(());
                        return;
                    };
                    let holder = main_app.state::<CurrentShortcut>();
                    let Ok(mut held) = holder.0.try_lock() else {
                        let _ = done.send(());
                        return;
                    };
                    retry_with(&conn, &mut AppRegistrar(&main_app), &mut held).unwrap_or(false)
                };
                if changed {
                    let _ = main_app.emit("pt:capture-status-changed", ());
                }
                let _ = done.send(());
            })
            .is_err()
            || wait.recv().is_err()
        {
            break;
        }
    });
}

#[cfg(test)]
#[path = "capture_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "capture_task_tests.rs"]
mod task_tests;
