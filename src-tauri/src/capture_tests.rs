use super::*;
use std::collections::HashSet;

#[derive(Default)]
struct FakeRegistrar {
    owned: HashSet<u32>,
    occupied_elsewhere: HashSet<u32>,
    unregister_failures: HashSet<u32>,
    calls: Vec<(&'static str, u32)>,
    missing_after_register: bool,
}

impl FakeRegistrar {
    fn holding(shortcuts: &[Shortcut]) -> Self {
        Self {
            owned: shortcuts.iter().map(Shortcut::id).collect(),
            ..Self::default()
        }
    }
}

impl ShortcutRegistrar for FakeRegistrar {
    fn is_registered(&self, shortcut: Shortcut) -> bool {
        self.owned.contains(&shortcut.id())
    }

    fn register(&mut self, shortcut: Shortcut) -> Result<(), String> {
        self.calls.push(("register", shortcut.id()));
        if self.occupied_elsewhere.contains(&shortcut.id()) {
            return Err("occupied by another process".into());
        }
        if self.owned.contains(&shortcut.id()) {
            return Err("already registered by this application".into());
        }
        if !self.missing_after_register {
            self.owned.insert(shortcut.id());
        }
        Ok(())
    }

    fn unregister(&mut self, shortcut: Shortcut) -> Result<(), String> {
        self.calls.push(("unregister", shortcut.id()));
        if self.unregister_failures.contains(&shortcut.id()) {
            return Err("unregister failed".into());
        }
        self.owned.remove(&shortcut.id());
        Ok(())
    }
}

fn key(combo: &str) -> Shortcut {
    combo.parse().unwrap()
}

fn connection() -> rusqlite::Connection {
    crate::db::test_connection()
}

fn ids(held: &[Shortcut]) -> Vec<u32> {
    held.iter().map(Shortcut::id).collect()
}

#[test]
fn capture_configured_defaults_use_memory_database() {
    let conn = connection();
    assert_eq!(configured(&conn), (DEFAULT_COMBO.into(), true));
    assert_eq!(setting(&conn, "capture.shortcut"), None);
    assert_eq!(setting(&conn, "capture.enabled"), None);
}

#[test]
fn capture_configured_reads_saved_combo_and_switch() {
    let conn = connection();
    save_configuration(&conn, "Ctrl+Shift+M", false).unwrap();
    assert_eq!(configured(&conn), ("Ctrl+Shift+M".into(), false));
    save_configuration(&conn, "Ctrl+Shift+M", true).unwrap();
    assert_eq!(configured(&conn), ("Ctrl+Shift+M".into(), true));
}

#[test]
fn capture_repeating_same_id_never_unregisters_or_registers() {
    let old = key(DEFAULT_COMBO);
    let mut registrar = FakeRegistrar::holding(&[old]);
    let mut held = vec![old];
    for combo in [DEFAULT_COMBO, "Control+Alt+KeyN", DEFAULT_COMBO] {
        apply_with(&mut registrar, &mut held, combo, true).unwrap();
    }
    assert!(registrar.calls.is_empty());
    assert_eq!(ids(&held), vec![old.id()]);
}

#[test]
fn capture_enable_registers_and_disable_unregisters() {
    let mut registrar = FakeRegistrar::default();
    let mut held = Vec::new();
    let shortcut = key(DEFAULT_COMBO);
    apply_with(&mut registrar, &mut held, DEFAULT_COMBO, true).unwrap();
    assert_eq!(ids(&held), vec![shortcut.id()]);
    assert!(registrar.is_registered(shortcut));
    apply_with(&mut registrar, &mut held, DEFAULT_COMBO, false).unwrap();
    assert!(held.is_empty());
    assert!(!registrar.is_registered(shortcut));
    assert_eq!(
        registrar.calls,
        vec![("register", shortcut.id()), ("unregister", shortcut.id())]
    );
}

#[test]
fn capture_rebind_registers_new_before_unregistering_old() {
    let old = key(DEFAULT_COMBO);
    let new = key("Ctrl+Shift+M");
    let mut registrar = FakeRegistrar::holding(&[old]);
    let mut held = vec![old];
    apply_with(&mut registrar, &mut held, "Ctrl+Shift+M", true).unwrap();
    assert_eq!(ids(&held), vec![new.id()]);
    assert!(!registrar.is_registered(old));
    assert!(registrar.is_registered(new));
    assert_eq!(
        registrar.calls,
        vec![("register", new.id()), ("unregister", old.id())]
    );
}

#[test]
fn capture_occupied_new_key_leaves_original_registered() {
    let old = key(DEFAULT_COMBO);
    let new = key("Ctrl+Shift+M");
    let mut registrar = FakeRegistrar::holding(&[old]);
    registrar.occupied_elsewhere.insert(new.id());
    let mut held = vec![old];
    let error = apply_with(&mut registrar, &mut held, "Ctrl+Shift+M", true).unwrap_err();
    assert!(error.contains("另一个进程占用"));
    assert!(error.contains("已沿用原来的"));
    assert_eq!(ids(&held), vec![old.id()]);
    assert!(registrar.is_registered(old));
    assert!(!registrar.is_registered(new));
    assert_eq!(registrar.calls, vec![("register", new.id())]);
}

#[test]
fn capture_invalid_combo_does_not_disturb_original() {
    let old = key(DEFAULT_COMBO);
    let mut registrar = FakeRegistrar::holding(&[old]);
    let mut held = vec![old];
    let error = apply_with(&mut registrar, &mut held, "not a shortcut", true).unwrap_err();
    assert!(error.contains("无法识别"));
    assert!(error.contains("已沿用原来的"));
    assert_eq!(ids(&held), vec![old.id()]);
    assert!(registrar.calls.is_empty());
}

#[test]
fn capture_old_unregister_failure_rolls_back_new_and_preserves_holder() {
    let old = key(DEFAULT_COMBO);
    let new = key("Ctrl+Shift+M");
    let mut registrar = FakeRegistrar::holding(&[old]);
    registrar.unregister_failures.insert(old.id());
    let mut held = vec![old];
    let error = apply_with(&mut registrar, &mut held, "Ctrl+Shift+M", true).unwrap_err();
    assert!(error.contains("无法注销原来的"));
    assert!(error.contains("已沿用原来的"));
    assert_eq!(ids(&held), vec![old.id()]);
    assert!(registrar.is_registered(old));
    assert!(!registrar.is_registered(new));
    assert_eq!(
        registrar.calls,
        vec![
            ("register", new.id()),
            ("unregister", old.id()),
            ("unregister", new.id())
        ]
    );
}

#[test]
fn capture_failed_rollback_keeps_both_holders_for_disable_retry() {
    let old = key(DEFAULT_COMBO);
    let new = key("Ctrl+Shift+M");
    let mut registrar = FakeRegistrar::holding(&[old]);
    registrar.unregister_failures.extend([old.id(), new.id()]);
    let mut held = vec![old];
    let error = apply_with(&mut registrar, &mut held, "Ctrl+Shift+M", true).unwrap_err();
    assert!(error.contains("也未能撤销"));
    assert_eq!(ids(&held), vec![old.id(), new.id()]);
    assert!(apply_with(&mut registrar, &mut held, DEFAULT_COMBO, false).is_err());
    assert_eq!(ids(&held), vec![old.id(), new.id()]);
    registrar.unregister_failures.clear();
    apply_with(&mut registrar, &mut held, DEFAULT_COMBO, false).unwrap();
    assert!(held.is_empty());
    assert!(registrar.owned.is_empty());
}

#[test]
fn capture_rebind_retry_recovers_when_new_key_is_already_owned() {
    let old = key(DEFAULT_COMBO);
    let new = key("Ctrl+Shift+M");
    let mut registrar = FakeRegistrar::holding(&[old, new]);
    let mut held = vec![old, new];
    apply_with(&mut registrar, &mut held, "Ctrl+Shift+M", true).unwrap();
    assert_eq!(ids(&held), vec![new.id()]);
    assert_eq!(registrar.calls, vec![("unregister", old.id())]);
}

#[test]
fn capture_external_occupancy_and_stale_holder_never_count_as_owned() {
    let shortcut = key(DEFAULT_COMBO);
    let mut registrar = FakeRegistrar::default();
    registrar.occupied_elsewhere.insert(shortcut.id());
    let mut held = vec![shortcut];
    let error = apply_with(&mut registrar, &mut held, DEFAULT_COMBO, true).unwrap_err();
    assert!(error.contains("另一个进程占用"));
    assert!(!error.contains("已沿用"));
    assert!(held.is_empty());
    assert!(!registrar.is_registered(shortcut));
    assert_eq!(registrar.calls, vec![("register", shortcut.id())]);
}

#[test]
fn capture_successful_register_requires_application_ownership() {
    let mut registrar = FakeRegistrar {
        missing_after_register: true,
        ..FakeRegistrar::default()
    };
    let mut held = Vec::new();
    let error = apply_with(&mut registrar, &mut held, DEFAULT_COMBO, true).unwrap_err();
    assert!(error.contains("未能确认本应用已注册"));
    assert!(held.is_empty());
}

#[test]
fn capture_config_success_persists_combo_switch_and_clears_error() {
    let conn = connection();
    set_last_error(&conn, "old failure").unwrap();
    let mut registrar = FakeRegistrar::default();
    let mut held = Vec::new();
    let info = configure_with(&conn, &mut registrar, &mut held, "Ctrl+Shift+M", true).unwrap();
    assert_eq!(info.combo, "Ctrl+Shift+M");
    assert!(info.enabled);
    assert!(info.registered);
    assert!(info.error.is_empty());
    assert_eq!(configured(&conn), ("Ctrl+Shift+M".into(), true));
    assert_eq!(setting(&conn, "capture.lastError"), Some(String::new()));
}

#[test]
fn capture_same_config_clears_old_error_without_touching_registration() {
    let conn = connection();
    set_last_error(&conn, "stale register error").unwrap();
    let shortcut = key(DEFAULT_COMBO);
    let mut registrar = FakeRegistrar::holding(&[shortcut]);
    let mut held = vec![shortcut];
    let info = configure_with(&conn, &mut registrar, &mut held, DEFAULT_COMBO, true).unwrap();
    assert!(info.registered);
    assert!(info.error.is_empty());
    assert!(registrar.calls.is_empty());
    assert_eq!(setting(&conn, "capture.lastError"), Some(String::new()));
}

#[test]
fn capture_failed_config_keeps_saved_combo_and_reports_retained_key() {
    let conn = connection();
    save_configuration(&conn, DEFAULT_COMBO, true).unwrap();
    let old = key(DEFAULT_COMBO);
    let mut registrar = FakeRegistrar::holding(&[old]);
    registrar
        .occupied_elsewhere
        .insert(key("Ctrl+Shift+M").id());
    let mut held = vec![old];
    let error = configure_with(&conn, &mut registrar, &mut held, "Ctrl+Shift+M", true)
        .err()
        .unwrap();
    assert!(error.contains("已沿用原来的"));
    assert_eq!(configured(&conn), (DEFAULT_COMBO.into(), true));
    assert_eq!(setting(&conn, "capture.lastError"), Some(error));
    let info = info_with(&conn, &registrar, &mut held).unwrap();
    assert_eq!(info.combo, DEFAULT_COMBO);
    assert!(info.registered);
    assert!(info.error.is_empty());
    assert_eq!(setting(&conn, "capture.lastError"), Some(String::new()));
}

#[test]
fn capture_disable_success_persists_off_and_clears_error_without_parsing_combo() {
    let conn = connection();
    set_last_error(&conn, "stale error").unwrap();
    let shortcut = key(DEFAULT_COMBO);
    let mut registrar = FakeRegistrar::holding(&[shortcut]);
    let mut held = vec![shortcut];
    let info = configure_with(
        &conn,
        &mut registrar,
        &mut held,
        "saved while disabled",
        false,
    )
    .unwrap();
    assert_eq!(info.combo, "saved while disabled");
    assert!(!info.enabled);
    assert!(!info.registered);
    assert!(info.error.is_empty());
    assert!(held.is_empty());
    assert_eq!(configured(&conn), ("saved while disabled".into(), false));
    assert_eq!(setting(&conn, "capture.lastError"), Some(String::new()));
    let calls = registrar.calls.clone();
    configure_with(&conn, &mut registrar, &mut held, DEFAULT_COMBO, false).unwrap();
    assert_eq!(registrar.calls, calls);
}

#[test]
fn capture_disable_failure_preserves_holder_and_saved_enabled_state() {
    let conn = connection();
    save_configuration(&conn, DEFAULT_COMBO, true).unwrap();
    let shortcut = key(DEFAULT_COMBO);
    let mut registrar = FakeRegistrar::holding(&[shortcut]);
    registrar.unregister_failures.insert(shortcut.id());
    let mut held = vec![shortcut];
    let error = configure_with(&conn, &mut registrar, &mut held, DEFAULT_COMBO, false)
        .err()
        .unwrap();
    assert!(error.contains("无法注销"));
    assert_eq!(ids(&held), vec![shortcut.id()]);
    assert_eq!(configured(&conn), (DEFAULT_COMBO.into(), true));
    assert_eq!(setting(&conn, "capture.lastError"), Some(error));
    let info = info_with(&conn, &registrar, &mut held).unwrap();
    assert!(info.enabled);
    assert!(info.registered);
    assert!(info.error.is_empty());
}

#[test]
fn capture_info_syncs_fallback_combo_and_clears_stale_error() {
    let conn = connection();
    save_configuration(&conn, "Ctrl+Shift+M", false).unwrap();
    set_last_error(&conn, "fallback succeeded but error was kept").unwrap();
    let shortcut = key(DEFAULT_COMBO);
    let registrar = FakeRegistrar::holding(&[shortcut]);
    let mut held = vec![shortcut];
    let info = info_with(&conn, &registrar, &mut held).unwrap();
    assert_eq!(key(&info.combo).id(), shortcut.id());
    assert!(info.enabled);
    assert!(info.registered);
    assert!(info.error.is_empty());
    assert_eq!(configured(&conn), (info.combo, true));
    assert_eq!(setting(&conn, "capture.lastError"), Some(String::new()));
}

#[test]
fn capture_info_preserves_equivalent_user_spelling() {
    let conn = connection();
    save_configuration(&conn, "Control+Alt+KeyN", true).unwrap();
    let shortcut = key(DEFAULT_COMBO);
    let registrar = FakeRegistrar::holding(&[shortcut]);
    let mut held = vec![shortcut];
    let info = info_with(&conn, &registrar, &mut held).unwrap();
    assert_eq!(info.combo, "Control+Alt+KeyN");
    assert_eq!(configured(&conn).0, "Control+Alt+KeyN");
    assert!(info.registered);
}

#[test]
fn capture_info_without_ownership_keeps_current_error_and_requested_enabled() {
    let conn = connection();
    set_last_error(&conn, "occupied by another application").unwrap();
    let shortcut = key(DEFAULT_COMBO);
    let mut registrar = FakeRegistrar::default();
    registrar.occupied_elsewhere.insert(shortcut.id());
    let mut held = vec![shortcut];
    let info = info_with(&conn, &registrar, &mut held).unwrap();
    assert_eq!(info.combo, DEFAULT_COMBO);
    assert!(info.enabled);
    assert!(!info.registered);
    assert_eq!(info.error, "occupied by another application");
    assert!(held.is_empty());
    assert!(registrar.calls.is_empty());
}

#[test]
fn capture_failed_initial_enable_saves_real_error_without_false_registration() {
    let conn = connection();
    let shortcut = key(DEFAULT_COMBO);
    let mut registrar = FakeRegistrar::default();
    registrar.occupied_elsewhere.insert(shortcut.id());
    let mut held = Vec::new();
    let error = configure_with(&conn, &mut registrar, &mut held, DEFAULT_COMBO, true)
        .err()
        .unwrap();
    assert_eq!(setting(&conn, "capture.lastError"), Some(error.clone()));
    let info = info_with(&conn, &registrar, &mut held).unwrap();
    assert!(!info.registered);
    assert!(info.enabled);
    assert_eq!(info.error, error);
}

#[test]
fn capture_configuration_storage_rolls_back_partial_settings_write() {
    let conn = connection();
    save_configuration(&conn, DEFAULT_COMBO, true).unwrap();
    set_last_error(&conn, "existing error").unwrap();
    conn.execute_batch(
        "CREATE TRIGGER fail_capture_enabled BEFORE INSERT ON settings
         WHEN NEW.key = 'capture.enabled'
         BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END;",
    )
    .unwrap();
    let error = save_configuration(&conn, "Ctrl+Shift+M", false).unwrap_err();
    assert!(error.to_string().contains("simulated storage failure"));
    assert_eq!(configured(&conn), (DEFAULT_COMBO.into(), true));
    assert_eq!(
        setting(&conn, "capture.lastError"),
        Some("existing error".into())
    );
}

#[test]
fn capture_old_instances_show_context_without_claiming_ownership() {
    let info = CaptureInfo {
        combo: DEFAULT_COMBO.into(),
        enabled: true,
        registered: false,
        error: "HotKey already registered: debug details".into(),
        notice: String::new(),
        other_instances: 0,
    };
    let detected = with_instance_notice(info.clone(), 2);
    assert!(!detected.registered);
    assert!(detected.error.is_empty());
    assert!(detected.notice.contains("旧窗口"));
    assert!(detected.notice.contains("可能"));
    let unknown = with_instance_notice(info.clone(), 0);
    assert!(!unknown.error.is_empty());
    let owned = with_instance_notice(
        CaptureInfo {
            registered: true,
            error: String::new(),
            ..info
        },
        2,
    );
    assert!(owned.notice.is_empty());
    assert!(owned.registered);
}

#[test]
fn capture_retry_takes_over_only_after_release_and_never_repeats_owned_key() {
    let conn = connection();
    let shortcut = key(DEFAULT_COMBO);
    let mut registrar = FakeRegistrar::default();
    registrar.occupied_elsewhere.insert(shortcut.id());
    let mut held = Vec::new();
    assert!(!retry_with(&conn, &mut registrar, &mut held).unwrap());
    assert!(!setting(&conn, "capture.lastError")
        .unwrap()
        .contains("HotKey"));
    registrar.occupied_elsewhere.clear();
    assert!(retry_with(&conn, &mut registrar, &mut held).unwrap());
    assert_eq!(setting(&conn, "capture.lastError"), Some(String::new()));
    let calls = registrar.calls.len();
    assert!(!retry_with(&conn, &mut registrar, &mut held).unwrap());
    assert_eq!(registrar.calls.len(), calls);
    configure_with(&conn, &mut registrar, &mut held, DEFAULT_COMBO, false).unwrap();
    let calls = registrar.calls.len();
    assert!(!retry_with(&conn, &mut registrar, &mut held).unwrap());
    assert_eq!(registrar.calls.len(), calls);
}

#[test]
fn capture_registered_status_read_does_not_rewrite_unchanged_configuration() {
    let conn = connection();
    save_configuration(&conn, DEFAULT_COMBO, true).unwrap();
    let shortcut = key(DEFAULT_COMBO);
    let registrar = FakeRegistrar::holding(&[shortcut]);
    let mut held = vec![shortcut];
    conn.execute_batch("CREATE TRIGGER detect_rewrite BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'unexpected status write'); END;").unwrap();
    assert!(info_with(&conn, &registrar, &mut held).unwrap().registered);
}

#[test]
fn capture_info_serializes_expected_frontend_shape() {
    let info = CaptureInfo {
        combo: DEFAULT_COMBO.into(),
        enabled: true,
        registered: false,
        error: "registration failed".into(),
        notice: String::new(),
        other_instances: 0,
    };
    assert_eq!(
        serde_json::to_value(info.clone()).unwrap(),
        serde_json::json!({
            "combo": DEFAULT_COMBO,
            "enabled": true,
            "registered": false,
            "error": "registration failed",
            "notice": "",
            "otherInstances": 0
        })
    );
}
