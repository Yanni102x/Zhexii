use super::{output, rules, schema, AgentError, Result};
use crate::{
    completion::{self, MutationError},
    db,
    models::{List, Step, Task},
    repository::*,
};
use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

pub(super) struct Service {
    pub connection: Connection,
    pub allow_write: bool,
}

impl Service {
    /// 校验工具、写权限和参数后执行读或写；写操作在单个立即事务内完成业务变更与 requestId 指纹账本，匹配重试回放原结果，参数冲突拒绝复用。
    pub fn call(&mut self, name: &str, args: Value) -> Result<Value> {
        let catalog = schema::catalog(true);
        let tool = catalog
            .iter()
            .find(|tool| tool["name"] == name)
            .ok_or_else(|| AgentError::new("UNKNOWN_TOOL", "不存在的工具"))?;
        let write = tool["annotations"]["readOnlyHint"] == false;
        if write && !self.allow_write {
            return Err(AgentError::new("READ_ONLY", "此服务以只读模式启动"));
        }
        schema::validate(&tool["inputSchema"], &args, "arguments")?;
        let today = Local::now().format("%Y-%m-%d").to_string();
        let tx = self.connection.transaction_with_behavior(if write {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        })?;
        if !write {
            let data = read(&tx, name, &args, &today, self.allow_write)?;
            tx.commit()?;
            return Ok(json!({"ok":true,"data":data}));
        }
        // Local-only ledger: no credentials, no sync/backup export, no automatic expiry.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS agent_requests (
            request_id TEXT PRIMARY KEY NOT NULL,
            fingerprint TEXT NOT NULL,
            result TEXT NOT NULL,
            created_at TEXT NOT NULL
        )",
        )?;
        let request_id = text(&args, "requestId");
        if request_id.trim().is_empty() {
            return Err(AgentError::invalid("requestId 不能为空白"));
        }
        let fingerprint = format!(
            "{:x}",
            Sha256::digest(canonical(&json!({"tool":name,"arguments":args})).as_bytes())
        );
        let previous: Option<(String, String)> = tx
            .query_row(
                "SELECT fingerprint, result FROM agent_requests WHERE request_id = ?1",
                [request_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((saved, result)) = previous {
            if fingerprint != saved {
                return Err(AgentError::new(
                    "IDEMPOTENCY_CONFLICT",
                    "requestId 已用于不同参数；新的意图必须使用新的 requestId",
                ));
            }
            let data: Value = serde_json::from_str(&result)
                .map_err(|_| AgentError::new("STORAGE_ERROR", "请求记录无法读取"))?;
            tx.commit()?;
            return Ok(json!({"ok":true,"data":data,"replayed":true}));
        }
        let data = mutate(&tx, name, &args, &today)?;
        tx.execute("INSERT INTO agent_requests (request_id, fingerprint, result, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![request_id, fingerprint, data.to_string(), db::next_timestamp([])])?;
        tx.commit()?;
        Ok(json!({"ok":true,"data":data,"replayed":false}))
    }
}

/// 按对象键排序生成稳定 JSON 表示，用于相同参数请求的幂等指纹；数组顺序保持不变。
fn canonical(value: &Value) -> String {
    match value {
        Value::Object(fields) => {
            let mut keys: Vec<_> = fields.keys().collect();
            keys.sort();
            format!(
                "{{{}}}",
                keys.iter()
                    .map(|key| format!("{}:{}", json!(key), canonical(&fields[*key])))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        Value::Array(values) => format!(
            "[{}]",
            values.iter().map(canonical).collect::<Vec<_>>().join(",")
        ),
        _ => value.to_string(),
    }
}

/// 读取指定参数的字符串值，缺失或非字符串时返回空串。
fn text<'a>(args: &'a Value, key: &str) -> &'a str {
    args[key].as_str().unwrap_or("")
}

/// 去除首尾空白并拒绝空名称或标题。
fn title(value: &Value) -> Result<String> {
    let title = value.as_str().unwrap_or("").trim();
    if title.is_empty() {
        return Err(AgentError::invalid("名称或标题 trim 后不能为空"));
    }
    Ok(title.to_owned())
}

/// 按 ID 加载任务；不存在或已清理时返回 NOT_FOUND。
fn task(c: &Connection, id: &str) -> Result<Task> {
    c.query_row(
        &format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1"),
        [id],
        row_to_task,
    )
    .optional()?
    .ok_or_else(|| AgentError::new("NOT_FOUND", "任务不存在或已清理"))
}

/// 按 ID 加载清单；不存在或已清理时返回 NOT_FOUND。
fn list(c: &Connection, id: &str) -> Result<List> {
    c.query_row(
        &format!("SELECT {LIST_COLS} FROM lists WHERE id = ?1"),
        [id],
        row_to_list,
    )
    .optional()?
    .ok_or_else(|| AgentError::new("NOT_FOUND", "清单不存在或已清理"))
}

/// 加载清单并拒绝已删除记录，供创建和移动等操作校验目标。
fn active_list(c: &Connection, id: &str) -> Result<List> {
    let list = list(c, id)?;
    if list.deleted_at.is_some() {
        return Err(AgentError::new(
            "DELETED",
            "所属或目标清单已删除，请先恢复清单",
        ));
    }
    Ok(list)
}

/// 按排序顺序读取任务的步骤。
fn steps(c: &Connection, id: &str) -> Result<Vec<Step>> {
    Ok(c.prepare(&format!(
        "SELECT {STEP_COLS} FROM steps WHERE task_id = ?1 ORDER BY sort_order, id"
    ))?
    .query_map([id], row_to_step)?
    .collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 组装任务详情、步骤、有效附件和所属清单状态；无法通过规则校验的旧重复规则以无效标记呈现。
fn task_json(c: &Connection, task: &Task) -> Result<Value> {
    let mut value = json!(task);
    let rule = task
        .repeat_rule
        .as_ref()
        .and_then(|rule| serde_json::from_str::<Value>(rule).ok())
        .filter(|rule| schema::validate_repeat(rule).is_ok());
    value["repeatRuleInvalid"] = json!(task.repeat_rule.is_some() && rule.is_none());
    value["repeatRule"] = rule.unwrap_or(Value::Null);
    value["steps"] = json!(steps(c, &task.id)?);
    value["listDeleted"] = json!(list(c, &task.list_id)?.deleted_at.is_some());
    let files = c.prepare("SELECT id, name, size, created_at FROM attachments WHERE task_id = ?1 AND deleted_at IS NULL ORDER BY created_at, id")?
        .query_map([&task.id], |row| Ok(json!({"id":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,"size":row.get::<_,i64>(2)?,"createdAt":row.get::<_,String>(3)?})))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    value["attachments"] = json!(files);
    Ok(value)
}

/// 将 expectedUpdatedAt 与当前版本比较；过期修改返回 CONFLICT 和当前版本供调用方重读。
fn check_version(actual: &str, args: &Value) -> Result<()> {
    if actual != text(args, "expectedUpdatedAt") {
        let mut error = AgentError::new(
            "CONFLICT",
            "记录已改变，请重新读取、核对意图后使用新 requestId 提交",
        );
        error.details = json!({"currentUpdatedAt":actual});
        return Err(error);
    }
    Ok(())
}

/// 执行规则、清单和任务只读查询；应用视图/状态/搜索条件、分页及字段裁剪，返回当前数据库状态。
fn read(c: &Connection, name: &str, args: &Value, today: &str, allow_write: bool) -> Result<Value> {
    match name {
        "arclet_get_rules" => {
            let topic = args["topic"].as_str().unwrap_or("overview");
            Ok(json!({
            "apiVersion":"1", "rulesVersion":"1", "localDate":today,
            "localNow":Local::now().to_rfc3339(), "utcOffset":Local::now().format("%:z").to_string(),
            "timezone":"device-local", "allowWrite":allow_write, "topic":topic, "rules":rules::text(topic)?
            }))
        }
        "arclet_list_lists" => {
            let include_deleted = args["includeDeleted"].as_bool().unwrap_or(false);
            let entity = args["entity"].as_str().unwrap_or("lists");
            let offset = args["offset"].as_u64().unwrap_or(0) as usize;
            let limit = args["limit"].as_u64().unwrap_or(output::PAGE_SIZE as u64) as usize;
            let (items, total): (Value, usize) = if entity == "groups" {
                let total = c.query_row("SELECT COUNT(*) FROM list_groups", [], |r| r.get(0))?;
                let groups = c.prepare(&format!("SELECT {GROUP_COLS} FROM list_groups ORDER BY sort_order, id LIMIT ?1 OFFSET ?2"))?
                    .query_map(params![limit, offset], row_to_group)?.collect::<rusqlite::Result<Vec<_>>>()?;
                (json!(groups), total)
            } else {
                let total = c.query_row(
                    "SELECT COUNT(*) FROM lists WHERE ?1 OR deleted_at IS NULL",
                    [include_deleted],
                    |r| r.get(0),
                )?;
                let lists = c.prepare(&format!("SELECT {LIST_COLS} FROM lists WHERE ?1 OR deleted_at IS NULL ORDER BY sort_order, id LIMIT ?2 OFFSET ?3"))?
                    .query_map(params![include_deleted, limit, offset], row_to_list)?.collect::<rusqlite::Result<Vec<_>>>()?;
                (json!(lists), total)
            };
            let mut result = json!({"total":total,"offset":offset,"nextOffset":if offset + limit < total { Some(offset + limit) } else { None }});
            result[entity] = items;
            Ok(result)
        }
        "arclet_get_task" => Ok(output::task_view(
            &task_json(c, &task(c, text(args, "taskId"))?)?,
            args["fields"].as_array().map_or(&[], Vec::as_slice),
        )),
        "arclet_list_tasks" => {
            let view = args["view"].as_str().unwrap_or("all");
            let status = args["status"].as_str().unwrap_or("open");
            if view == "list" && args.get("listId").is_none() {
                return Err(AgentError::invalid("view=list 必须提供 listId"));
            }
            if let Some(id) = args["listId"].as_str() {
                list(c, id)?;
            }
            let query = args["query"]
                .as_str()
                .map(|query| query.trim().to_lowercase());
            if query.as_ref().is_some_and(String::is_empty) {
                return Err(AgentError::invalid("query 不能为空白"));
            }
            let tasks = c
                .prepare(&format!(
                    "SELECT {TASK_COLS} FROM tasks ORDER BY sort_order, id"
                ))?
                .query_map([], row_to_task)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut matching = Vec::new();
            for task in tasks {
                let alive =
                    task.deleted_at.is_none() && list(c, &task.list_id)?.deleted_at.is_none();
                if match status {
                    "deleted" => task.deleted_at.is_none(),
                    "all" => !alive,
                    "completed" => !alive || task.completed_at.is_none(),
                    _ => !alive || task.completed_at.is_some(),
                } {
                    continue;
                }
                if args["listId"].as_str().is_some_and(|id| task.list_id != id) {
                    continue;
                }
                if match view {
                    "myday" => task.my_day_date.as_deref() != Some(today),
                    "important" => !task.is_important,
                    "planned" => task.due_date.is_none() && task.reminder_at.is_none(),
                    _ => false,
                } {
                    continue;
                }
                if let Some(query) = &query {
                    if !task.title.to_lowercase().contains(query)
                        && !task.note.to_lowercase().contains(query)
                        && !steps(c, &task.id)?
                            .iter()
                            .any(|step| step.title.to_lowercase().contains(query))
                    {
                        continue;
                    }
                }
                matching.push(task);
            }
            matching.sort_by(|a, b| {
                let order = if status == "completed" {
                    db::compare_timestamps(
                        b.completed_at.as_deref().unwrap_or(""),
                        a.completed_at.as_deref().unwrap_or(""),
                    )
                } else if view == "myday" {
                    a.my_day_order.total_cmp(&b.my_day_order)
                } else {
                    a.sort_order.total_cmp(&b.sort_order)
                };
                order.then_with(|| a.id.cmp(&b.id))
            });
            let offset = args["offset"].as_u64().unwrap_or(0) as usize;
            let limit = args["limit"].as_u64().unwrap_or(output::PAGE_SIZE as u64) as usize;
            let total = matching.len();
            let items: Vec<Value> = matching
                .iter()
                .skip(offset)
                .take(limit)
                .map(|task| {
                    task_json(c, task).map(|value| {
                        output::task_view(
                            &value,
                            args["fields"].as_array().map_or(&[], Vec::as_slice),
                        )
                    })
                })
                .collect::<Result<_>>()?;
            Ok(
                json!({"tasks":items,"total":total,"offset":offset,"nextOffset":if offset + limit < total { Some(offset + limit) } else { None },"localDate":today}),
            )
        }
        _ => Err(AgentError::new("UNKNOWN_TOOL", "不存在的读取工具")),
    }
}

/// 计算清单内未删除任务的下一个排序值。
fn next_order(c: &Connection, list_id: &str) -> Result<f64> {
    Ok(c.query_row("SELECT COALESCE(MAX(sort_order), 0) + 1 FROM tasks WHERE list_id = ?1 AND deleted_at IS NULL", [list_id], |r| r.get(0))?)
}

/// 计算指定日期我的一天任务的下一个排序值。
fn day_order(c: &Connection, today: &str) -> Result<f64> {
    Ok(c.query_row("SELECT COALESCE(MAX(my_day_order), 0) + 1 FROM tasks WHERE my_day_date = ?1 AND deleted_at IS NULL", [today], |r| r.get(0))?)
}

/// 按 patch 中实际提供的字段更新任务；null 清除可空日期或重复规则，移动前校验目标清单并追加到末尾。
fn patch_task(c: &Connection, task: &mut Task, patch: &Value, today: &str) -> Result<()> {
    if let Some(value) = patch.get("title") {
        task.title = title(value)?;
    }
    if let Some(value) = patch["note"].as_str() {
        task.note = value.into();
    }
    if let Some(id) = patch["listId"].as_str() {
        active_list(c, id)?;
        if task.list_id != id {
            task.list_id = id.into();
            task.sort_order = next_order(c, id)?;
        }
    }
    if let Some(value) = patch["isImportant"].as_bool() {
        task.is_important = value;
    }
    if let Some(value) = patch["myDay"].as_bool() {
        if value && task.my_day_date.as_deref() != Some(today) {
            task.my_day_order = day_order(c, today)?;
        }
        task.my_day_date = value.then(|| today.into());
    }
    for (key, target) in [
        ("dueDate", &mut task.due_date),
        ("reminderAt", &mut task.reminder_at),
    ] {
        if let Some(value) = patch.get(key) {
            *target = value.as_str().map(str::to_owned);
        }
    }
    if let Some(value) = patch.get("repeatRule") {
        task.repeat_rule = (!value.is_null()).then(|| value.to_string());
    }
    Ok(())
}

/// 在指定或当前有效默认清单中构造新任务，应用字段校验后写入当前事务。
fn create_task(c: &Connection, args: &Value, today: &str) -> Result<Value> {
    let list_id = match args["listId"].as_str() {
        Some(id) => active_list(c, id)?.id,
        None => c.query_row("SELECT id FROM lists WHERE is_default = 1 AND deleted_at IS NULL ORDER BY sort_order, id LIMIT 1", [], |r| r.get(0))
            .optional()?.ok_or_else(|| AgentError::new("NOT_FOUND", "没有有效的默认清单，请指定 listId"))?,
    };
    let now = db::next_timestamp([]);
    let mut task = Task {
        id: db::new_id(),
        list_id,
        title: String::new(),
        note: String::new(),
        is_important: false,
        due_date: None,
        reminder_at: None,
        repeat_rule: None,
        my_day_date: None,
        my_day_order: 0.0,
        completed_at: None,
        series_id: None,
        sort_order: 0.0,
        flag_source: None,
        created_at: now.clone(),
        updated_at: now,
        deleted_at: None,
    };
    task.sort_order = next_order(c, &task.list_id)?;
    patch_task(c, &mut task, args, today)?;
    upsert_task(c, &task)?;
    task_json(c, &task)
}

/// 将完成操作的参数错误和存储错误映射为 Agent 错误。
fn mutation_error(error: MutationError) -> AgentError {
    match error {
        MutationError::Invalid(message) => AgentError::invalid(&message),
        MutationError::Storage(error) => error.into(),
    }
}

/// 委托共享完成逻辑；返回更新任务及可能产生的重复任务后继实例。
fn complete(c: &Connection, task: Task, completed: bool, today: &str) -> Result<Value> {
    let result = completion::complete_task(c, task, completed, today).map_err(mutation_error)?;
    let successor = result
        .successor
        .as_ref()
        .map(|task| task_json(c, task))
        .transpose()?;
    Ok(json!({"task":task_json(c, &result.task)?,"successor":successor}))
}

/// 校验步骤归属与重复 ID 后整体替换步骤；保留已有步骤标识及仍勾选时的完成时间，并由共享逻辑更新父任务。
fn replace_steps(c: &Connection, task: &mut Task, args: &Value) -> Result<()> {
    let old = steps(c, &task.id)?;
    let mut seen = HashSet::new();
    let now = db::next_timestamp([task.updated_at.as_str()]);
    let mut next = Vec::new();
    for (index, value) in args["steps"].as_array().unwrap().iter().enumerate() {
        let previous = if let Some(id) = value["id"].as_str() {
            if !seen.insert(id) {
                return Err(AgentError::invalid("步骤 id 重复"));
            }
            Some(old.iter().find(|step| step.id == id).ok_or_else(|| {
                AgentError::new("NOT_FOUND", "步骤不属于此任务；新增步骤请省略 id")
            })?)
        } else {
            None
        };
        let done = value["completed"].as_bool().unwrap();
        next.push(Step {
            id: previous
                .map(|step| step.id.clone())
                .unwrap_or_else(db::new_id),
            task_id: task.id.clone(),
            title: title(&value["title"])?,
            completed_at: if done {
                Some(
                    previous
                        .and_then(|step| step.completed_at.clone())
                        .unwrap_or_else(|| now.clone()),
                )
            } else {
                None
            },
            sort_order: (index + 1) as f64,
            created_at: previous
                .map(|step| step.created_at.clone())
                .unwrap_or_else(|| now.clone()),
        });
    }
    *task = completion::replace_steps(c, &task.id, &next).map_err(mutation_error)?;
    Ok(())
}

/// 按 patch 更新清单名称、外观和分组；分组 ID 必须存在，null 表示移出分组。
fn patch_list(c: &Connection, list: &mut List, patch: &Value) -> Result<()> {
    if let Some(value) = patch.get("name") {
        list.name = title(value)?;
    }
    if let Some(value) = patch["emoji"].as_str() {
        list.emoji = value.into();
    }
    if let Some(value) = patch["color"].as_str() {
        list.color = value.into();
    }
    if let Some(value) = patch.get("groupId") {
        if let Some(id) = value.as_str() {
            let exists: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM list_groups WHERE id = ?1)",
                [id],
                |r| r.get(0),
            )?;
            if !exists {
                return Err(AgentError::new("NOT_FOUND", "分组不存在"));
            }
        }
        list.group_id = value.as_str().map(str::to_owned);
    }
    Ok(())
}

/// 在当前写事务中分派各类任务和清单变更；既有记录先检查版本，逐项委托事务内仓储操作。
fn mutate(c: &Connection, name: &str, args: &Value, today: &str) -> Result<Value> {
    if name == "arclet_create_task" {
        return create_task(c, args, today);
    }
    if name == "arclet_create_list" {
        let now = db::next_timestamp([]);
        let mut list = List {
            id: db::new_id(),
            name: String::new(),
            emoji: String::new(),
            color: "slate".into(),
            group_id: None,
            is_default: false,
            sort_order: c.query_row(
                "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM lists WHERE deleted_at IS NULL",
                [],
                |r| r.get(0),
            )?,
            created_at: now.clone(),
            updated_at: now,
            deleted_at: None,
        };
        patch_list(c, &mut list, args)?;
        upsert_list(c, &list)?;
        return Ok(json!(list));
    }
    if name.ends_with("_list") {
        let mut item = list(c, text(args, "listId"))?;
        check_version(&item.updated_at, args)?;
        if name == "arclet_update_list" {
            active_list(c, &item.id)?;
            patch_list(c, &mut item, &args["patch"])?;
            item.updated_at = db::next_timestamp([item.updated_at.as_str()]);
            upsert_list(c, &item)?;
            return Ok(json!(item));
        }
        let mut affected = Vec::<String>::new();
        if name == "arclet_delete_list" {
            if item.deleted_at.is_none()
                && c.query_row(
                    "SELECT COUNT(*) FROM lists WHERE id != ?1 AND deleted_at IS NULL",
                    [&item.id],
                    |row| row.get::<_, i64>(0),
                )? == 0
            {
                return Err(AgentError::new(
                    "LAST_LIST",
                    "至少保留一个清单，请先新建其他清单",
                ));
            }
            if item.deleted_at.is_none() {
                affected = c.prepare("SELECT id FROM tasks WHERE list_id = ?1 AND deleted_at IS NULL ORDER BY id")?
                    .query_map([&item.id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
                delete_list_in(c, &item.id)?;
            }
        } else if name == "arclet_restore_list" {
            if let Some(deleted) = &item.deleted_at {
                affected = c
                    .prepare(
                        "SELECT id FROM tasks WHERE list_id = ?1 AND deleted_at = ?2 ORDER BY id",
                    )?
                    .query_map(params![item.id, deleted], |r| r.get(0))?
                    .collect::<rusqlite::Result<_>>()?;
                restore_list_in(c, &item.id)?;
            }
        }
        return Ok(json!({"list":list(c, &item.id)?,"affectedTaskIds":affected}));
    }
    let mut item = task(c, text(args, "taskId"))?;
    check_version(&item.updated_at, args)?;
    active_list(c, &item.list_id)?;
    if item.deleted_at.is_some() && !matches!(name, "arclet_restore_task" | "arclet_delete_task") {
        return Err(AgentError::new("DELETED", "任务已删除，请先恢复"));
    }
    match name {
        "arclet_update_task" => {
            patch_task(c, &mut item, &args["patch"], today)?;
            item.updated_at = db::next_timestamp([item.updated_at.as_str()]);
            upsert_task(c, &item)?;
        }
        "arclet_set_completed" => {
            return complete(c, item, args["completed"].as_bool().unwrap(), today)
        }
        "arclet_delete_task" | "arclet_restore_task" => {
            set_task_deleted(c, &item.id, name == "arclet_delete_task")?;
            item = task(c, &item.id)?;
        }
        "arclet_replace_steps" => replace_steps(c, &mut item, args)?,
        _ => return Err(AgentError::new("UNKNOWN_TOOL", "不存在的写入工具")),
    }
    task_json(c, &item)
}
