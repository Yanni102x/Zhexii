//! The advertised JSON Schemas are also used for runtime validation.
use super::{AgentError, Result};
use chrono::{Datelike, NaiveDate, NaiveDateTime};
use serde_json::{json, Value};

/// 生成带非空约束和最大长度的字符串 schema。
fn string(max: usize) -> Value {
    json!({"type":"string", "minLength":1, "maxLength":max})
}

/// 生成禁止额外字段并声明必填项的对象 schema。
fn object(properties: Value, required: &[&str]) -> Value {
    json!({"type":"object", "properties":properties, "required":required, "additionalProperties":false})
}

/// 把现有 schema 的类型扩展为可接受 null。
fn nullable(mut schema: Value) -> Value {
    schema["type"] = json!([schema["type"].as_str().unwrap(), "null"]);
    schema
}

/// 生成日期字符串 schema。
fn date() -> Value {
    json!({"type":"string", "format":"date"})
}

/// 声明任务详情展开字段的白名单、去重要求和数量上限。
fn fields() -> Value {
    json!({"type":"array","items":{"type":"string","enum":["title","note","steps","attachments","repeatRule","all"]},"uniqueItems":true,"maxItems":6})
}

/// 定义创建或修改任务可接收的字段及其类型、范围和日期格式。
fn task_fields() -> Value {
    json!({
        "title": string(1000),
        "note": {"type":"string", "maxLength":100000},
        "listId": string(128),
        "isImportant": {"type":"boolean"},
        "myDay": {"type":"boolean", "description":"加入/移出本地今天。"},
        "dueDate": nullable(date()),
        "reminderAt": {"type":["string","null"], "format":"local-datetime", "description":"本地 YYYY-MM-DDTHH:mm，不带时区。"},
        "repeatRule": nullable(object(json!({
            "kind": {"type":"string","enum":["daily","weekdays","weekly","monthly","yearly","custom"]},
            "interval": {"type":"integer","minimum":1,"maximum":99},
            "weekdays": {"type":"array","items":{"type":"integer","minimum":0,"maximum":6},"uniqueItems":true,"maxItems":7},
            "endDate": nullable(date())
        }), &["kind","interval"]))
    })
}

/// 委托共享重复规则校验，并把规则错误转换为参数错误。
pub(super) fn validate_repeat(rule: &Value) -> Result<()> {
    crate::repeat::validate_rule(rule).map_err(|error| AgentError::invalid(&error))
}

/// 构造 MCP 工具描述与只读、幂等和开放世界提示；仅写工具带破坏性提示。
fn tool(name: &str, description: &str, schema: Value, write: bool, destructive: bool) -> Value {
    let mut annotations =
        json!({"readOnlyHint":!write,"idempotentHint":true,"openWorldHint":false});
    // MCP ignores destructiveHint on read-only tools.
    if write {
        annotations["destructiveHint"] = json!(destructive);
    }
    json!({"name":name, "description":description, "inputSchema":schema,"annotations":annotations})
}

/// 为写操作 schema 加入 requestId，并为修改现有记录加入 expectedUpdatedAt。
fn mutation(mut fields: Value, required: &[&str], existing: bool) -> Value {
    fields["requestId"] = string(128);
    let mut required = required.to_vec();
    required.push("requestId");
    if existing {
        fields["expectedUpdatedAt"] = string(64);
        required.push("expectedUpdatedAt");
    }
    object(fields, &required)
}

/// 构建只读工具目录；仅 allow_write 为真时附加写工具。
pub(super) fn catalog(allow_write: bool) -> Vec<Value> {
    let mut tools = vec![
        tool(
            "arclet_get_rules",
            "按需查规则和设备时间；默认短概览，all 才返回全文。",
            object(
                json!({"topic":{"type":"string","enum":["overview","tasks","dates","repeat","mutations","consistency","limits","all"]}}),
                &[],
            ),
            false,
            false,
        ),
        tool(
            "arclet_list_lists",
            "分页查清单（默认）或分组，默认20条；同名按ID区分。",
            object(
                json!({
                    "entity":{"type":"string","enum":["lists","groups"]},"includeDeleted":{"type":"boolean"},
                    "offset":{"type":"integer","minimum":0,"maximum":1000000},"limit":{"type":"integer","minimum":1,"maximum":200}
                }),
                &[],
            ),
            false,
            false,
        ),
        tool(
            "arclet_list_tasks",
            "默认20条未完成摘要；条件取交集，query查标题/备注/步骤；fields按需展开。",
            object(
                json!({
                    "view":{"type":"string","enum":["all","myday","important","planned","list"]},
                    "listId":string(128), "query":{"type":"string","minLength":1,"maxLength":1000},
                    "status":{"type":"string","enum":["open","completed","all","deleted"]},
                    "offset":{"type":"integer","minimum":0,"maximum":1000000},
                    "limit":{"type":"integer","minimum":1,"maximum":200}, "fields":fields()
                }),
                &[],
            ),
            false,
            false,
        ),
        tool(
            "arclet_get_task",
            "读摘要及指定fields（all为全部），含删除记录。",
            object(json!({"taskId":string(128),"fields":fields()}), &["taskId"]),
            false,
            false,
        ),
    ];
    if !allow_write {
        return tools;
    }
    tools.push(tool(
        "arclet_create_task",
        "创建任务并返回摘要；默认清单、未完成。标题trim后非空。",
        mutation(task_fields(), &["title"], false),
        true,
        false,
    ));
    let mut patch = object(task_fields(), &[]);
    patch["minProperties"] = json!(1);
    tools.push(tool(
        "arclet_update_task",
        "patch 省略保留、null清除；移动到目标末尾。返回摘要。",
        mutation(
            json!({"taskId":string(128),"patch":patch}),
            &["taskId", "patch"],
            true,
        ),
        true,
        true,
    ));
    tools.push(tool(
        "arclet_set_completed",
        "设完成状态；重复任务生成successor，取消完成保留它；细则见repeat主题。",
        mutation(
            json!({"taskId":string(128),"completed":{"type":"boolean"}}),
            &["taskId", "completed"],
            true,
        ),
        true,
        true,
    ));
    for (name, description) in [
        (
            "arclet_delete_task",
            "软删除当前实例，返回摘要；不删除整个序列。",
        ),
        (
            "arclet_restore_task",
            "恢复未清理任务，所属清单须有效；使用删除后的版本。",
        ),
    ] {
        tools.push(tool(
            name,
            description,
            mutation(json!({"taskId":string(128)}), &["taskId"], true),
            true,
            name.contains("delete"),
        ));
    }
    let list_fields = json!({
        "name":string(200), "emoji":{"type":"string","maxLength":32},
        "color":{"type":"string","enum":["red","orange","amber","olive","green","teal","blue","indigo","violet","magenta","slate"]},
        "groupId":nullable(string(128))
    });
    tools.push(tool(
        "arclet_create_list",
        "创建普通清单；groupId 只能选已有分组。",
        mutation(list_fields.clone(), &["name"], false),
        true,
        false,
    ));
    let mut patch = object(list_fields, &[]);
    patch["minProperties"] = json!(1);
    tools.push(tool(
        "arclet_update_list",
        "修改清单；groupId:null 移出分组，默认身份不可改。",
        mutation(
            json!({"listId":string(128),"patch":patch}),
            &["listId", "patch"],
            true,
        ),
        true,
        true,
    ));
    for (name, description) in [
        (
            "arclet_delete_list",
            "软删清单及任务，保留一个、交接默认。返回数量及最多20个ID。",
        ),
        (
            "arclet_restore_list",
            "恢复清单及随此次删除的任务；返回数量和最多20个ID。",
        ),
    ] {
        tools.push(tool(
            name,
            description,
            mutation(json!({"listId":string(128)}), &["listId"], true),
            true,
            name.contains("delete"),
        ));
    }
    tools.push(tool("arclet_replace_steps", "整体替换步骤（遗漏删除）；已有项带id。新增会重新打开任务；勾完不自动完成。", mutation(json!({
        "taskId":string(128),
        "steps":{"type":"array","maxItems":200,"items":object(json!({"id":string(128),"title":string(1000),"completed":{"type":"boolean"}}), &["title","completed"])}
    }), &["taskId","steps"], true), true, true));
    tools
}

/// 严格解析有效 YYYY-MM-DD，并限制年份为 0100–9999。
pub(super) fn parse_date(text: &str) -> Result<NaiveDate> {
    NaiveDate::parse_from_str(text, "%Y-%m-%d")
        .ok()
        .filter(|date| {
            (100..=9999).contains(&date.year()) && date.format("%Y-%m-%d").to_string() == text
        })
        .ok_or_else(|| AgentError::invalid("日期必须是有效的 YYYY-MM-DD，年份为 0100–9999"))
}

/// 递归校验参数类型、字段白名单、必填项、长度、范围、枚举、唯一性和日期格式。
pub(super) fn validate(schema: &Value, value: &Value, path: &str) -> Result<()> {
    let invalid = |why: &str| AgentError::invalid(&format!("{path}: {why}"));
    let types: Vec<&str> = match &schema["type"] {
        Value::String(kind) => vec![kind],
        Value::Array(kinds) => kinds.iter().filter_map(Value::as_str).collect(),
        _ => return Err(invalid("接口 schema 缺少类型")),
    };
    if !types.iter().any(|kind| match *kind {
        "null" => value.is_null(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "object" => value.is_object(),
        "array" => value.is_array(),
        "integer" => value.as_i64().is_some(),
        _ => false,
    }) {
        return Err(invalid("参数类型不符"));
    }
    if value.is_null() {
        return Ok(());
    }
    if let Some(options) = schema["enum"].as_array() {
        if !options.contains(value) {
            return Err(invalid("不支持的选项"));
        }
    }
    if let Some(text) = value.as_str() {
        let length = text.chars().count() as u64;
        if schema["minLength"].as_u64().is_some_and(|min| length < min)
            || schema["maxLength"].as_u64().is_some_and(|max| length > max)
        {
            return Err(invalid("字符串长度超出范围"));
        }
        match schema["format"].as_str() {
            Some("date") => {
                parse_date(text)?;
            }
            Some("local-datetime") => {
                let valid = NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M")
                    .ok()
                    .is_some_and(|at| {
                        (100..=9999).contains(&at.year())
                            && at.format("%Y-%m-%dT%H:%M").to_string() == text
                    });
                if !valid {
                    return Err(invalid(
                        "提醒必须是有效的本地 YYYY-MM-DDTHH:mm，不带 Z/偏移量",
                    ));
                }
            }
            _ => {}
        }
    }
    if let Some(number) = value.as_i64() {
        if schema["minimum"].as_i64().is_some_and(|min| number < min)
            || schema["maximum"].as_i64().is_some_and(|max| number > max)
        {
            return Err(invalid("数值超出范围"));
        }
    }
    if let Some(fields) = value.as_object() {
        if schema["minProperties"]
            .as_u64()
            .is_some_and(|min| fields.len() < min as usize)
        {
            return Err(invalid("至少提供一个要修改的字段"));
        }
        if let Some(required) = schema["required"].as_array() {
            for key in required.iter().filter_map(Value::as_str) {
                if !fields.contains_key(key) {
                    return Err(invalid(&format!("缺少 {key}")));
                }
            }
        }
        for (key, field) in fields {
            let child = schema["properties"]
                .get(key)
                .ok_or_else(|| invalid(&format!("未知字段 {key}")))?;
            validate(child, field, &format!("{path}.{key}"))?;
        }
    }
    if let Some(items) = value.as_array() {
        if schema["maxItems"]
            .as_u64()
            .is_some_and(|max| items.len() > max as usize)
        {
            return Err(invalid("数组超出长度限制"));
        }
        for (index, item) in items.iter().enumerate() {
            if schema["uniqueItems"] == true && items[..index].contains(item) {
                return Err(invalid("数组存在重复项"));
            }
            validate(&schema["items"], item, &format!("{path}[{index}]"))?;
        }
    }
    Ok(())
}
