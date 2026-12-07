use super::*;
use rusqlite::TransactionBehavior;
use serde_json::json;

const TODAY: &str = "2026-12-04";
const INITIAL: &str = "2026-01-01T00:00:00Z";

/// 创建含默认清单和固定截止日期父任务的内存库，为完成与步骤测试提供基础记录。
fn fixture() -> Connection {
    let c = db::test_connection();
    c.execute_batch(
        "INSERT INTO lists (id,name,is_default,sort_order,created_at,updated_at)
         VALUES ('inbox','Synthetic',1,1,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
         INSERT INTO tasks (id,list_id,title,due_date,created_at,updated_at)
         VALUES ('parent','inbox','Synthetic','2026-12-03','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');",
    )
    .unwrap();
    c
}

/// 根据指定 ID 构造已完成的测试步骤，归属于固定父任务并使用固定时间。
fn step(id: &str) -> Step {
    Step {
        id: id.into(),
        task_id: "parent".into(),
        title: id.into(),
        completed_at: Some(INITIAL.into()),
        sort_order: 1.0,
        created_at: INITIAL.into(),
    }
}

/// 按排序值和 ID 读取固定父任务的全部步骤，供测试比较替换结果。
fn stored_steps(c: &Connection) -> Vec<Step> {
    c.prepare(&format!(
        "SELECT {STEP_COLS} FROM steps WHERE task_id = 'parent' ORDER BY sort_order, id"
    ))
    .unwrap()
    .query_map([], row_to_step)
    .unwrap()
    .collect::<rusqlite::Result<Vec<_>>>()
    .unwrap()
}

/// 统计内存测试库中所有任务，用于检测失败残留或重复后继。
fn count_tasks(c: &Connection) -> i64 {
    c.query_row("SELECT COUNT(*) FROM tasks", [], |row| row.get(0))
        .unwrap()
}

/// 验证损坏 JSON 与共享非法规则样例均拒绝完成任务，且不改变原任务或新增后继。
#[test]
fn native_completion_rejects_malformed_rules_without_changing_the_task() {
    let mut c = fixture();
    let mut rules = vec!["{broken".to_owned()];
    let invalid: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../tests/repeat-invalid.json")).unwrap();
    rules.extend(invalid.into_iter().map(|rule| rule.to_string()));
    for raw in rules {
        c.execute(
            "UPDATE tasks SET repeat_rule = ?1 WHERE id = 'parent'",
            [&raw],
        )
        .unwrap();
        let before = active_task(&c, "parent").unwrap();
        {
            let tx = c
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .unwrap();
            assert!(set_completed(&tx, "parent", true, TODAY).is_err(), "{raw}");
        }
        let after = active_task(&c, "parent").unwrap();
        assert_eq!(json!(after), json!(before), "{raw}");
        assert_eq!(count_tasks(&c), 1, "{raw}");
    }
}

/// 验证规则校验兼容合法可选字段，日期计算结果与前后端共享回归样例一致。
#[test]
fn shared_rule_validator_preserves_supported_optional_fields_and_fixtures() {
    for rule in [
        json!({"kind":"weekly","interval":2}),
        json!({"kind":"weekly","interval":2,"weekdays":[]}),
        json!({"kind":"daily","interval":1,"endDate":null}),
        json!({"kind":"custom","interval":99,"weekdays":[0,1,2,3,4,5,6]}),
    ] {
        repeat::validate_rule(&rule).unwrap();
        repeat::next_occurrence(&rule, TODAY).unwrap();
    }
    let fixtures: serde_json::Value =
        serde_json::from_str(include_str!("../../tests/repeat-cases.json")).unwrap();
    for case in fixtures.as_array().unwrap() {
        assert_eq!(
            json!(repeat::next_occurrence(&case["rule"], case["from"].as_str().unwrap()).unwrap()),
            case["next"],
            "{}",
            case["name"]
        );
    }
}

/// 验证完成重复任务复制步骤并重置为未完成、平移提醒，重复完成或重开后再完成不重复生成后继。
#[test]
fn native_completion_is_idempotent_and_reopening_keeps_the_successor() {
    let mut c = fixture();
    c.execute(
        "UPDATE tasks SET repeat_rule = ?1, reminder_at = '2026-12-02T09:00' WHERE id = 'parent'",
        [json!({"kind":"daily","interval":1}).to_string()],
    )
    .unwrap();
    {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        replace_steps(&tx, "parent", &[step("original")]).unwrap();
        tx.commit().unwrap();
    }
    let completed = {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        let result = set_completed(&tx, "parent", true, TODAY).unwrap();
        let next = result.successor.as_ref().unwrap();
        assert_eq!(next.due_date.as_deref(), Some(TODAY));
        assert_eq!(next.reminder_at.as_deref(), Some("2026-12-03T09:00"));
        assert_eq!(next.my_day_date.as_deref(), Some(TODAY));
        assert_eq!(result.steps.len(), 1);
        assert_ne!(result.steps[0].id, "original");
        assert_eq!(result.steps[0].task_id, next.id);
        assert!(result.steps[0].completed_at.is_none());
        assert_eq!(result.steps[0].created_at, INITIAL);
        tx.commit().unwrap();
        result.task
    };
    {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        let again = set_completed(&tx, "parent", true, TODAY).unwrap();
        assert_eq!(json!(again.task), json!(completed));
        assert!(again.successor.is_none());
        assert!(again.steps.is_empty());
        tx.commit().unwrap();
    }
    {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        assert!(set_completed(&tx, "parent", false, TODAY)
            .unwrap()
            .task
            .completed_at
            .is_none());
        let finished = set_completed(&tx, "parent", true, TODAY).unwrap();
        assert!(finished.task.completed_at.is_some());
        assert!(finished.successor.is_none());
        tx.commit().unwrap();
    }
    assert_eq!(count_tasks(&c), 2);
    assert!(stored_steps(&c)[0].completed_at.is_some());
}

/// 注入后继步骤复制失败，验证父任务、后继任务和原有步骤均回滚到操作前状态。
#[test]
fn failed_successor_step_copy_rolls_back_both_tasks() {
    let mut c = fixture();
    c.execute(
        "UPDATE tasks SET repeat_rule = ?1 WHERE id = 'parent'",
        [json!({"kind":"daily","interval":1}).to_string()],
    )
    .unwrap();
    {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        replace_steps(&tx, "parent", &[step("original")]).unwrap();
        tx.commit().unwrap();
    }
    let before = active_task(&c, "parent").unwrap();
    c.execute_batch("CREATE TRIGGER reject_copy BEFORE INSERT ON steps WHEN NEW.task_id <> 'parent' BEGIN SELECT RAISE(ABORT, 'synthetic copy failure'); END;").unwrap();
    {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        assert!(set_completed(&tx, "parent", true, TODAY).is_err());
    }
    assert_eq!(json!(active_task(&c, "parent").unwrap()), json!(before));
    assert_eq!(count_tasks(&c), 1);
    assert_eq!(stored_steps(&c)[0].id, "original");
}

/// 验证编辑或删除原步骤不重开父任务，新增步骤 ID 即使已完成也会重开父任务。
#[test]
fn shared_steps_reopen_only_when_new_ids_are_added() {
    let mut c = fixture();
    {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        replace_steps(&tx, "parent", &[step("original")]).unwrap();
        set_completed(&tx, "parent", true, TODAY).unwrap();
        tx.commit().unwrap();
    }
    let done = active_task(&c, "parent").unwrap();
    {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        let mut edited = step("original");
        edited.title = "edited".into();
        edited.completed_at = None;
        let parent = replace_steps(&tx, "parent", &[edited]).unwrap();
        assert_eq!(parent.completed_at, done.completed_at);
        assert_ne!(parent.updated_at, done.updated_at);
        tx.commit().unwrap();
    }
    {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        let parent = replace_steps(&tx, "parent", &[]).unwrap();
        assert_eq!(parent.completed_at, done.completed_at);
        tx.commit().unwrap();
    }
    {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        // Even a new step already marked complete must reopen its parent.
        let parent = replace_steps(&tx, "parent", &[step("new")]).unwrap();
        assert!(parent.completed_at.is_none());
        assert_eq!(json!(active_task(&tx, "parent").unwrap()), json!(parent));
        assert_eq!(stored_steps(&tx)[0].id, "new");
        tx.commit().unwrap();
    }
    assert!(active_task(&c, "parent").unwrap().completed_at.is_none());
}

/// 验证步骤归属错误或 ID 重复时返回业务错误，并保留父任务与原步骤。
#[test]
fn invalid_step_ownership_or_duplicate_ids_preserves_the_parent_and_steps() {
    let mut c = fixture();
    {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        replace_steps(&tx, "parent", &[step("original")]).unwrap();
        set_completed(&tx, "parent", true, TODAY).unwrap();
        tx.commit().unwrap();
    }
    let before = json!(active_task(&c, "parent").unwrap());
    let before_steps = json!(stored_steps(&c));
    let mut wrong_owner = step("new");
    wrong_owner.task_id = "other".into();
    for invalid in [vec![wrong_owner], vec![step("new"), step("new")]] {
        {
            let tx = c
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .unwrap();
            assert!(matches!(
                replace_steps(&tx, "parent", &invalid),
                Err(MutationError::Invalid(_))
            ));
        }
        assert_eq!(json!(active_task(&c, "parent").unwrap()), before);
        assert_eq!(json!(stored_steps(&c)), before_steps);
    }
}

/// 分别注入步骤插入和父任务更新失败，验证步骤集合及父任务完成状态全部回滚。
#[test]
fn failed_steps_or_parent_write_restores_previous_steps_and_completion() {
    for trigger in [
        "CREATE TRIGGER reject_write BEFORE INSERT ON steps WHEN NEW.id = 'new' BEGIN SELECT RAISE(ABORT, 'synthetic step failure'); END;",
        "CREATE TRIGGER reject_write BEFORE UPDATE ON tasks WHEN NEW.id = 'parent' BEGIN SELECT RAISE(ABORT, 'synthetic parent failure'); END;",
    ] {
        let mut c = fixture();
        {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
            replace_steps(&tx, "parent", &[step("original")]).unwrap();
            set_completed(&tx, "parent", true, TODAY).unwrap();
            tx.commit().unwrap();
        }
        let before = active_task(&c, "parent").unwrap();
        let before_steps = json!(stored_steps(&c));
        c.execute_batch(trigger).unwrap();
        {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
            assert!(matches!(
                replace_steps(&tx, "parent", &[step("new")]),
                Err(MutationError::Storage(_))
            ));
        }
        assert_eq!(json!(active_task(&c, "parent").unwrap()), json!(before));
        assert_eq!(json!(stored_steps(&c)), before_steps);
    }
}
