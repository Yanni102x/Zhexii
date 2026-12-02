//! Context-sized views. Full values remain available via explicit read fields.
use serde_json::{json, Value};

pub(super) const PAGE_SIZE: usize = 20;
const TITLE_CHARS: usize = 160;

pub(super) fn task_view(task: &Value, fields: &[Value]) -> Value {
    if fields.iter().any(|field| field == "all") {
        return task.clone();
    }
    let mut summary = json!({});
    for key in [
        "id",
        "listId",
        "title",
        "updatedAt",
        "isImportant",
        "dueDate",
        "reminderAt",
        "myDayDate",
        "completedAt",
        "deletedAt",
        "listDeleted",
        "repeatRuleInvalid",
    ] {
        summary[key] = task[key].clone();
    }
    let title = task["title"].as_str().unwrap_or("");
    if title.chars().count() > TITLE_CHARS {
        summary["title"] = json!(title.chars().take(TITLE_CHARS).collect::<String>());
        summary["titleTruncated"] = json!(true);
    }
    summary["hasNote"] = json!(task["note"].as_str().is_some_and(|note| !note.is_empty()));
    summary["hasRepeat"] =
        json!(!task["repeatRule"].is_null() || task["repeatRuleInvalid"] == true);
    let steps = task["steps"].as_array();
    summary["stepCount"] = json!(steps.map_or(0, Vec::len));
    summary["stepDone"] = json!(steps.map_or(0, |steps| steps
        .iter()
        .filter(|step| !step["completedAt"].is_null())
        .count()));
    summary["attachmentCount"] = json!(task["attachments"].as_array().map_or(0, Vec::len));
    for field in fields.iter().filter_map(Value::as_str) {
        summary[field] = task[field].clone();
        if field == "title" {
            summary.as_object_mut().unwrap().remove("titleTruncated");
        }
    }
    summary
}

/// Compact the public response after business logic/ledger replay, including old receipts.
/// The ledger keeps the original operation result; reads still return the current state.
pub(super) fn compact_write(name: &str, result: &mut Value) {
    if result["ok"] != true {
        return;
    }
    let data = &mut result["data"];
    match name {
        "arclet_create_task"
        | "arclet_update_task"
        | "arclet_delete_task"
        | "arclet_restore_task"
        | "arclet_replace_steps" => *data = task_view(data, &[]),
        "arclet_set_completed" => {
            data["task"] = task_view(&data["task"], &[]);
            if !data["successor"].is_null() {
                data["successor"] = task_view(&data["successor"], &[]);
            }
        }
        "arclet_delete_list" | "arclet_restore_list" => {
            if let Some(ids) = data["affectedTaskIds"].as_array_mut() {
                let count = ids.len();
                ids.truncate(PAGE_SIZE);
                data["affectedTaskCount"] = json!(count);
                data["affectedTaskIdsTruncated"] = json!(count > PAGE_SIZE);
            }
        }
        _ => {}
    }
}
