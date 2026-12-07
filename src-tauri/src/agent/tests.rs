use super::*;
use crate::db;
use serde_json::json;

/// 创建仅含合成清单和合成同步设置的测试服务，按参数决定是否开放写入。
fn fixture(write: bool) -> Service {
    let connection = db::test_connection();
    connection
        .execute_batch(
            "INSERT INTO lists (id,name,is_default,sort_order,created_at,updated_at)
        VALUES ('inbox','合成任务',1,1,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
        INSERT INTO settings (key,value) VALUES ('sync.config','synthetic-secret');",
        )
        .unwrap();
    Service {
        connection,
        allow_write: write,
    }
}

/// 通过 Agent 创建合成任务并返回响应中的任务数据。
fn create(service: &mut Service, request_id: &str) -> Value {
    service
        .call(
            "arclet_create_task",
            json!({"requestId":request_id,"title":"合成任务"}),
        )
        .unwrap()["data"]
        .clone()
}

/// 用任务当前版本组装带 requestId 的修改参数。
fn edit_args(task: &Value, request_id: &str) -> Value {
    json!({"requestId":request_id,"taskId":task["id"],"expectedUpdatedAt":task["updatedAt"]})
}

#[test]
/// 验证只读工具发现、规则按需读取、敏感设置不出现在响应且默认只读不建账本。
fn tools_rules_and_read_only_are_discoverable_without_secrets() {
    let mut service = fixture(false);
    assert_eq!(schema::catalog(false).len(), 4);
    assert_eq!(schema::catalog(true).len(), 14);
    let rules = service.call("arclet_get_rules", json!({})).unwrap();
    assert_eq!(rules["data"]["allowWrite"], false);
    assert!(rules["data"]["localDate"].as_str().unwrap().len() == 10);
    assert!(rules["data"]["rules"]
        .as_str()
        .unwrap()
        .contains("expectedUpdatedAt"));
    let lists = service.call("arclet_list_lists", json!({})).unwrap();
    assert!(!lists.to_string().contains("synthetic-secret"));
    assert_eq!(
        service
            .call(
                "arclet_create_task",
                json!({"requestId":"x","title":"test"})
            )
            .unwrap_err()
            .code,
        "READ_ONLY"
    );
    let tables: i64 = service
        .connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name = 'agent_requests'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(tables, 0);
}

#[test]
/// 验证写请求跨服务重建后按相同指纹回放，并拒绝同 requestId 的不同参数。
fn request_replays_persist_and_conflicting_reuse_is_rejected() {
    let mut service = fixture(true);
    let args = json!({"requestId":"one","title":"  同一请求  ","note":"keep spaces  "});
    let first = service.call("arclet_create_task", args.clone()).unwrap();
    assert_eq!(first["data"]["title"], "同一请求");
    assert_eq!(first["data"]["note"], "keep spaces  ");
    let mut restarted = Service {
        connection: service.connection,
        allow_write: true,
    };
    let replay = restarted.call("arclet_create_task", args).unwrap();
    assert_eq!(replay["replayed"], true);
    assert_eq!(replay["data"], first["data"]);
    assert_eq!(
        restarted
            .connection
            .query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    let error = restarted
        .call(
            "arclet_create_task",
            json!({"requestId":"one","title":"different"}),
        )
        .unwrap_err();
    assert_eq!(error.code, "IDEMPOTENCY_CONFLICT");
    assert_eq!(
        service::Service::call(
            &mut restarted,
            "arclet_create_task",
            json!({"requestId":"other","title":"different"})
        )
        .unwrap()["replayed"],
        false
    );
}

#[test]
/// 验证参数严格校验、patch 中省略与 null 的区别，以及过期版本冲突详情。
fn validation_is_strict_and_patch_distinguishes_missing_from_null() {
    let mut service = fixture(true);
    for extra in [
        json!({"completedAt":"2026-01-01T00:00:00Z"}),
        json!({"dueDate":"2026-02-30"}),
        json!({"reminderAt":"2026-11-26T09:00Z"}),
        json!({"title":"  "}),
        json!({"title":null}),
        json!({"repeatRule":{"kind":"daily","interval":0}}),
    ] {
        let mut args = json!({"requestId":"invalid","title":"test"});
        args.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        assert_eq!(
            service.call("arclet_create_task", args).unwrap_err().code,
            "INVALID_ARGUMENT"
        );
    }
    assert_eq!(
        service
            .call(
                "arclet_create_task",
                json!({"requestId":"invalid","title":"test","listId":"missing"})
            )
            .unwrap_err()
            .code,
        "NOT_FOUND"
    );
    let saved = service.call("arclet_create_task", json!({"requestId":"dated","title":"test","dueDate":"2026-12-01","reminderAt":"2026-12-01T09:00"})).unwrap()["data"].clone();
    let mut args = edit_args(&saved, "clear-due");
    args["patch"] = json!({"dueDate":null});
    let updated = service.call("arclet_update_task", args).unwrap()["data"].clone();
    assert!(updated["dueDate"].is_null());
    assert_eq!(updated["reminderAt"], saved["reminderAt"]);
    let mut stale = edit_args(&saved, "stale");
    stale["patch"] = json!({"title":"overwrite"});
    let conflict = service.call("arclet_update_task", stale).unwrap_err();
    assert_eq!(conflict.code, "CONFLICT");
    assert_eq!(conflict.details["currentUpdatedAt"], updated["updatedAt"]);
}

#[test]
/// 验证重复任务完成产生后继、保留步骤而不复制附件，且相同请求只应用一次。
fn completion_is_atomic_deduplicated_and_clones_steps_not_attachments() {
    let mut service = fixture(true);
    let saved = service.call("arclet_create_task", json!({"requestId":"repeat","title":"例行","dueDate":"2026-01-31","reminderAt":"2026-01-30T09:00","repeatRule":{"kind":"monthly","interval":1}})).unwrap()["data"].clone();
    let mut args = edit_args(&saved, "steps");
    args["steps"] = json!([{"title":"step","completed":true}]);
    let saved = service.call("arclet_replace_steps", args).unwrap()["data"].clone();
    service.connection.execute("INSERT INTO attachments (id,task_id,name,size,rel_path,created_at) VALUES ('attachment',?1,'sample.txt',1,'private-path','2026-01-01T00:00:00Z')", [saved["id"].as_str().unwrap()]).unwrap();
    let mut args = edit_args(&saved, "finish");
    args["completed"] = json!(true);
    let result = service.call("arclet_set_completed", args.clone()).unwrap()["data"].clone();
    assert_eq!(result["successor"]["dueDate"], "2026-02-28");
    assert_eq!(result["successor"]["reminderAt"], "2026-02-27T09:00");
    assert!(result["successor"]["steps"][0]["completedAt"].is_null());
    assert_eq!(result["successor"]["attachments"], json!([]));
    assert!(!result.to_string().contains("private-path"));
    assert_eq!(
        service.call("arclet_set_completed", args).unwrap()["replayed"],
        true
    );
    let mut reopen = edit_args(&result["task"], "reopen");
    reopen["completed"] = json!(false);
    let reopened = service.call("arclet_set_completed", reopen).unwrap()["data"]["task"].clone();
    let mut finish = edit_args(&reopened, "finish-again");
    finish["completed"] = json!(true);
    assert!(service.call("arclet_set_completed", finish).unwrap()["data"]["successor"].is_null());
    assert_eq!(
        service
            .connection
            .query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        2
    );
}

#[test]
/// 注入后继任务写入失败，验证完成状态与账本一并回滚且修复后可重试。
fn a_failed_successor_write_rolls_back_the_whole_operation_and_ledger() {
    let mut service = fixture(true);
    let saved = service.call("arclet_create_task", json!({"requestId":"repeat","title":"daily","dueDate":"2026-11-26","repeatRule":{"kind":"daily","interval":1}})).unwrap()["data"].clone();
    service.connection.execute_batch("CREATE TRIGGER reject_successor BEFORE INSERT ON tasks WHEN NEW.series_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;").unwrap();
    let mut args = edit_args(&saved, "finish");
    args["completed"] = json!(true);
    assert_eq!(
        service
            .call("arclet_set_completed", args.clone())
            .unwrap_err()
            .code,
        "STORAGE_ERROR"
    );
    let current = service
        .call("arclet_get_task", json!({"taskId":saved["id"]}))
        .unwrap();
    assert!(current["data"]["completedAt"].is_null());
    assert_eq!(current["data"]["updatedAt"], saved["updatedAt"]);
    service
        .connection
        .execute_batch("DROP TRIGGER reject_successor")
        .unwrap();
    assert_eq!(
        service.call("arclet_set_completed", args).unwrap()["replayed"],
        false
    );
}

#[test]
/// 验证步骤只能由所属任务引用、替换会更新父任务版本，并覆盖步骤搜索和新增后重开任务。
fn steps_validate_ownership_and_update_parent_clock() {
    let mut service = fixture(true);
    let saved = create(&mut service, "a");
    let other = create(&mut service, "b");
    let mut args = edit_args(&saved, "step-a");
    args["steps"] = json!([{"title":"SEARCHABLE","completed":false}]);
    let with_step = service.call("arclet_replace_steps", args).unwrap()["data"].clone();
    assert_ne!(with_step["updatedAt"], saved["updatedAt"]);
    let mut args = edit_args(&other, "bad-step");
    args["steps"] = json!([{"id":with_step["steps"][0]["id"],"title":"other","completed":false}]);
    assert_eq!(
        service.call("arclet_replace_steps", args).unwrap_err().code,
        "NOT_FOUND"
    );
    let found = service
        .call("arclet_list_tasks", json!({"query":"searchable","limit":1}))
        .unwrap();
    assert_eq!(found["data"]["total"], 1);
    assert_eq!(found["data"]["tasks"][0]["id"], saved["id"]);
    let mut done = edit_args(&with_step, "complete");
    done["completed"] = json!(true);
    let done = service.call("arclet_set_completed", done).unwrap()["data"]["task"].clone();
    let mut add = edit_args(&done, "add-step");
    add["steps"] = json!([{"title":"new","completed":false}]);
    let reopened = service.call("arclet_replace_steps", add).unwrap()["data"].clone();
    assert!(reopened["completedAt"].is_null());
    assert_eq!(reopened["steps"].as_array().unwrap().len(), 1);
}

#[test]
/// 验证清单软删除/恢复只影响本次级联任务、保留原先删除项并交接默认清单。
fn list_delete_restore_preserves_prior_deletions_and_hands_off_default() {
    let mut service = fixture(true);
    assert_eq!(service.call("arclet_delete_list", json!({"requestId":"last-list","listId":"inbox","expectedUpdatedAt":"2026-01-01T00:00:00Z"})).unwrap_err().code, "LAST_LIST");
    let list = service
        .call(
            "arclet_create_list",
            json!({"requestId":"list","name":"Synthetic"}),
        )
        .unwrap()["data"]
        .clone();
    let args = |key: &str| json!({"requestId":key,"title":key,"listId":list["id"]});
    let a = service.call("arclet_create_task", args("a")).unwrap()["data"].clone();
    let b = service.call("arclet_create_task", args("b")).unwrap()["data"].clone();
    let b = service
        .call("arclet_delete_task", edit_args(&b, "delete-b"))
        .unwrap()["data"]
        .clone();
    let deleted = service.call("arclet_delete_list", json!({"requestId":"delete-list","listId":list["id"],"expectedUpdatedAt":list["updatedAt"]})).unwrap()["data"].clone();
    assert_eq!(deleted["affectedTaskIds"], json!([a["id"]]));
    assert_eq!(
        service
            .call("arclet_restore_task", edit_args(&b, "restore-b"))
            .unwrap_err()
            .code,
        "DELETED"
    );
    let restored = service.call("arclet_restore_list", json!({"requestId":"restore-list","listId":list["id"],"expectedUpdatedAt":deleted["list"]["updatedAt"]})).unwrap();
    assert_eq!(restored["data"]["affectedTaskIds"], json!([a["id"]]));
    assert!(service
        .call("arclet_get_task", json!({"taskId":a["id"]}))
        .unwrap()["data"]["deletedAt"]
        .is_null());
    assert!(!service
        .call("arclet_get_task", json!({"taskId":b["id"]}))
        .unwrap()["data"]["deletedAt"]
        .is_null());
    let deleted_default = service.call("arclet_delete_list", json!({"requestId":"default","listId":"inbox","expectedUpdatedAt":"2026-01-01T00:00:00Z"})).unwrap();
    assert!(!deleted_default["data"]["list"]["deletedAt"].is_null());
    let task_after_delete = create(&mut service, "after-default-deletion");
    assert_eq!(task_after_delete["listId"], list["id"]);
}

#[test]
/// 验证任务视图和状态筛选、分页，以及删除数据只在相应状态中可见。
fn queries_filter_views_status_and_paginate_without_exposing_deleted_data() {
    let mut service = fixture(true);
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let a = service.call("arclet_create_task", json!({"requestId":"a","title":"A","myDay":true,"isImportant":true,"reminderAt":format!("{today}T09:00")})).unwrap()["data"].clone();
    let b = create(&mut service, "b");
    for view in ["myday", "important", "planned"] {
        assert_eq!(
            service
                .call("arclet_list_tasks", json!({"view":view}))
                .unwrap()["data"]["tasks"][0]["id"],
            a["id"]
        );
    }
    let page = service
        .call("arclet_list_tasks", json!({"limit":1}))
        .unwrap();
    assert_eq!(page["data"]["nextOffset"], 1);
    let next = service
        .call("arclet_list_tasks", json!({"offset":1,"limit":1}))
        .unwrap();
    assert_ne!(
        page["data"]["tasks"][0]["id"],
        next["data"]["tasks"][0]["id"]
    );
    service
        .call("arclet_delete_task", edit_args(&b, "del"))
        .unwrap();
    assert_eq!(
        service
            .call("arclet_list_tasks", json!({"status":"all"}))
            .unwrap()["data"]["total"],
        1
    );
    assert_eq!(
        service
            .call("arclet_list_tasks", json!({"status":"deleted"}))
            .unwrap()["data"]["tasks"][0]["id"],
        b["id"]
    );
}

#[test]
/// 验证 MCP 握手、资源、工具错误和通知处理；通知中的工具调用不执行。
fn protocol_handles_handshake_errors_resources_and_notifications() {
    let mut service = fixture(true);
    let messages = [
        json!({"jsonrpc":"2.0","id":0,"method":"tools/list"}),
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":PROTOCOL,"capabilities":{},"clientInfo":{"name":"test","version":"1"}}}),
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":"arclet_create_task","arguments":{"requestId":"notification","title":"must not execute"}}}),
        json!({"jsonrpc":"2.0","id":2,"method":"resources/read","params":{"uri":RULES_URI}}),
        json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"arclet_get_task","arguments":{"taskId":"missing"}}}),
        json!({"jsonrpc":"2.0","id":4,"method":"ping"}),
    ];
    let input = messages
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
        + "\n{bad-json}\n";
    let mut output = Vec::new();
    serve(&mut service, input.as_bytes(), &mut output).unwrap();
    let output: Vec<Value> = String::from_utf8(output)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(output.len(), 6);
    assert_eq!(output[0]["error"]["code"], -32002);
    assert_eq!(output[1]["result"]["instructions"], rules::INSTRUCTIONS);
    assert_eq!(output[2]["result"]["contents"][0]["text"], RULES);
    assert_eq!(output[3]["result"]["isError"], true);
    assert!(output[3]["result"].get("structuredContent").is_none());
    let error: Value =
        serde_json::from_str(output[3]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(error["error"]["code"], "NOT_FOUND");
    assert_eq!(output[5]["error"]["code"], -32700);
    assert_eq!(
        service
            .connection
            .query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
/// 验证超限 JSON-RPC 行返回错误后，后续请求仍能独立处理。
fn oversized_protocol_message_does_not_corrupt_the_next_request() {
    let mut service = fixture(false);
    let mut input = vec![b' '; MAX_MESSAGE + 10];
    input.extend_from_slice(b"\n{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n");
    let mut output = Vec::new();
    serve(&mut service, input.as_slice(), &mut output).unwrap();
    let lines: Vec<Value> = String::from_utf8(output)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["error"]["code"], -32600);
    assert_eq!(lines[1]["id"], 1);
}

#[test]
/// 用共享前端重复规则样例核对 Rust 的下一次发生时间。
fn recurrence_matches_shared_frontend_fixtures() {
    let fixtures: Value =
        serde_json::from_str(include_str!("../../../tests/repeat-cases.json")).unwrap();
    for case in fixtures.as_array().unwrap() {
        let next =
            crate::repeat::next_occurrence(&case["rule"], case["from"].as_str().unwrap()).unwrap();
        assert_eq!(json!(next), case["next"], "{}", case["name"]);
    }
}

#[test]
/// 验证不兼容旧重复规则会显式标为无效、阻止完成且可通过合法修改修复。
fn malformed_existing_repeat_is_visible_and_never_silently_changes_its_interval() {
    let mut service = fixture(true);
    let saved = create(&mut service, "legacy-repeat");
    // Imported rules may be accepted differently by JS number coercion; require repair.
    service
        .connection
        .execute(
            "UPDATE tasks SET repeat_rule = ?2 WHERE id = ?1",
            rusqlite::params![
                saved["id"].as_str().unwrap(),
                r#"{"kind":"daily","interval":"3"}"#
            ],
        )
        .unwrap();
    let current = service
        .call("arclet_get_task", json!({"taskId":saved["id"]}))
        .unwrap()["data"]
        .clone();
    assert_eq!(current["repeatRuleInvalid"], true);
    assert!(current["repeatRule"].is_null());
    let mut done = edit_args(&current, "finish-malformed");
    done["completed"] = json!(true);
    assert_eq!(
        service.call("arclet_set_completed", done).unwrap_err().code,
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        service
            .connection
            .query_row(
                "SELECT COUNT(*) FROM agent_requests WHERE request_id = 'finish-malformed'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        0
    );
    let current = service
        .call("arclet_get_task", json!({"taskId":saved["id"]}))
        .unwrap()["data"]
        .clone();
    assert!(current["completedAt"].is_null());
    let mut repair = edit_args(&current, "repair-repeat");
    repair["patch"] = json!({"repeatRule":{"kind":"daily","interval":3}});
    assert_eq!(
        service.call("arclet_update_task", repair).unwrap()["data"]["repeatRuleInvalid"],
        false
    );
}

#[test]
/// 验证默认规则上下文和工具目录保持预算内，并且仅按请求返回主题或全文。
fn rules_are_on_demand_and_default_context_stays_within_budget() {
    assert!(rules::INSTRUCTIONS.len() <= 700);
    let catalog = json!({"tools":schema::catalog(true)}).to_string();
    assert!(
        catalog.len() <= 10 * 1024,
        "Tool catalog: {} bytes",
        catalog.len()
    );
    let mut service = fixture(false);
    let overview = service.call("arclet_get_rules", json!({})).unwrap();
    assert!(overview.to_string().len() < 1600);
    assert!(!overview["data"]["rules"].as_str().unwrap().contains("## "));
    for (topic, heading) in rules::TOPICS {
        let data = service
            .call("arclet_get_rules", json!({"topic":topic}))
            .unwrap();
        let text = data["data"]["rules"].as_str().unwrap();
        assert!(text.starts_with(&format!("## {heading}")));
        assert_eq!(text.matches("## ").count(), 1);
    }
    assert_eq!(
        service
            .call("arclet_get_rules", json!({"topic":"all"}))
            .unwrap()["data"]["rules"],
        RULES
    );
    assert_eq!(
        service
            .call("arclet_get_rules", json!({"topic":"unknown"}))
            .unwrap_err()
            .code,
        "INVALID_ARGUMENT"
    );
}

#[test]
/// 验证摘要对长标题和内容限量，显式 fields 与搜索仍可访问完整原值。
fn summary_reads_bound_large_content_but_fields_and_search_keep_full_fidelity() {
    let mut service = fixture(true);
    let title = "长标题🦊".repeat(100);
    let note = format!("{}needle", "原始备注".repeat(15000));
    let saved = service
        .call(
            "arclet_create_task",
            json!({"requestId":"big","title":title,"note":note}),
        )
        .unwrap()["data"]
        .clone();
    let mut steps = edit_args(&saved, "big-steps");
    steps["steps"] = json!([{"title":"保留的步骤","completed":true}]);
    let full = service.call("arclet_replace_steps", steps).unwrap()["data"].clone();
    let read = |fields: Value| json!({"taskId":full["id"],"fields":fields});
    let summary = service.call("arclet_get_task", read(json!([]))).unwrap()["data"].clone();
    assert!(summary.to_string().len() < 1600);
    assert_eq!(summary["title"].as_str().unwrap().chars().count(), 160);
    assert_eq!(summary["titleTruncated"], true);
    assert_eq!(summary["hasNote"], true);
    assert_eq!(summary["stepCount"], 1);
    assert_eq!(summary["stepDone"], 1);
    for field in ["note", "steps", "attachments", "repeatRule"] {
        assert!(summary.get(field).is_none());
    }
    let selected = service
        .call("arclet_get_task", read(json!(["title", "steps"])))
        .unwrap()["data"]
        .clone();
    assert_eq!(selected["title"], title);
    assert!(selected.get("titleTruncated").is_none());
    assert_eq!(selected["steps"], full["steps"]);
    assert!(selected.get("note").is_none());
    assert_eq!(
        service
            .call("arclet_get_task", read(json!(["note"])))
            .unwrap()["data"]["note"],
        note
    );
    assert_eq!(
        service
            .call("arclet_get_task", read(json!(["all"])))
            .unwrap()["data"],
        full
    );
    let found = service
        .call("arclet_list_tasks", json!({"query":"needle"}))
        .unwrap();
    assert_eq!(found["data"]["tasks"][0]["id"], full["id"]);
    assert!(found["data"]["tasks"][0].get("note").is_none());
    assert_eq!(
        service
            .call(
                "arclet_list_tasks",
                json!({"query":"needle","fields":["note"]})
            )
            .unwrap()["data"]["tasks"][0]["note"],
        note
    );
    assert_eq!(
        service
            .call("arclet_get_task", read(json!(["unknown"])))
            .unwrap_err()
            .code,
        "INVALID_ARGUMENT"
    );
    for index in 0..20 {
        create(&mut service, &format!("page-{index}"));
    }
    let page = service.call("arclet_list_tasks", json!({})).unwrap();
    assert_eq!(page["data"]["total"], 21);
    assert_eq!(page["data"]["tasks"].as_array().unwrap().len(), 20);
    assert_eq!(page["data"]["nextOffset"], 20);
    assert_eq!(
        service
            .call("arclet_list_tasks", json!({"offset":20}))
            .unwrap()["data"]["tasks"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

/// 通过 JSON-RPC 工具调用并解析文本响应，确认使用单个文本块且不返回结构化副本。
fn tool_reply(service: &mut Service, name: &str, args: Value) -> (Value, Value) {
    let reply = dispatch(service, &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":args}}), &mut true).unwrap();
    assert!(reply["result"].get("structuredContent").is_none());
    assert_eq!(reply["result"]["content"].as_array().unwrap().len(), 1);
    let data =
        serde_json::from_str(reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    (reply, data)
}

#[test]
/// 验证新写响应和旧账本回放均裁剪长内容，而显式读取仍可取回原文。
fn wire_writes_and_legacy_replays_do_not_echo_long_content() {
    let mut service = fixture(true);
    let args = json!({"requestId":"long-receipt","title":"synthetic","note":"X".repeat(100000),"repeatRule":{"kind":"daily","interval":1}});
    // Populate a full historical ledger result, as older versions did.
    let saved = service.call("arclet_create_task", args.clone()).unwrap()["data"].clone();
    let (wire, replay) = tool_reply(&mut service, "arclet_create_task", args);
    assert!(wire.to_string().len() < 1600);
    assert_eq!(replay["replayed"], true);
    assert!(replay["data"].get("note").is_none());
    assert_eq!(replay["data"]["id"], saved["id"]);
    let mut args = edit_args(&saved, "complete-long");
    args["completed"] = json!(true);
    let (wire, done) = tool_reply(&mut service, "arclet_set_completed", args);
    assert!(wire.to_string().len() < 2600);
    assert_eq!(done["data"]["successor"]["hasNote"], true);
    assert!(done["data"]["successor"].get("note").is_none());
    assert_eq!(
        service
            .call(
                "arclet_get_task",
                json!({"taskId":done["data"]["successor"]["id"],"fields":["note"]})
            )
            .unwrap()["data"]["note"],
        saved["note"]
    );
}

#[test]
/// 验证清单与分组分页，以及大量级联删除回执只返回有限 ID 并保留总数。
fn list_group_pages_and_large_delete_receipts_are_bounded() {
    let mut service = fixture(true);
    let list = service
        .call(
            "arclet_create_list",
            json!({"requestId":"bulk-list","name":"Synthetic"}),
        )
        .unwrap()["data"]
        .clone();
    for index in 0..23 {
        service.call("arclet_create_task", json!({"requestId":format!("child-{index}"),"title":format!("Child {index}"),"listId":list["id"]})).unwrap();
        service.connection.execute("INSERT INTO list_groups (id,name,created_at,updated_at) VALUES (?1,?1,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')", [format!("group-{index:02}")]).unwrap();
        service
            .call(
                "arclet_create_list",
                json!({"requestId":format!("list-{index}"),"name":format!("List {index}")}),
            )
            .unwrap();
    }
    let lists = service.call("arclet_list_lists", json!({})).unwrap()["data"].clone();
    assert_eq!(lists["lists"].as_array().unwrap().len(), 20);
    assert_eq!(lists["total"], 25);
    assert!(lists.get("groups").is_none());
    let groups = service
        .call("arclet_list_lists", json!({"entity":"groups"}))
        .unwrap()["data"]
        .clone();
    assert_eq!(groups["groups"].as_array().unwrap().len(), 20);
    assert_eq!(groups["total"], 23);
    assert_eq!(
        service
            .call("arclet_list_lists", json!({"entity":"groups","offset":20}))
            .unwrap()["data"]["groups"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    let (_, deleted) = tool_reply(
        &mut service,
        "arclet_delete_list",
        json!({"requestId":"delete-many","listId":list["id"],"expectedUpdatedAt":list["updatedAt"]}),
    );
    assert_eq!(deleted["data"]["affectedTaskCount"], 23);
    assert_eq!(deleted["data"]["affectedTaskIdsTruncated"], true);
    assert_eq!(
        deleted["data"]["affectedTaskIds"].as_array().unwrap().len(),
        20
    );
    let remaining = service
        .call(
            "arclet_list_tasks",
            json!({"listId":list["id"],"status":"deleted","offset":20}),
        )
        .unwrap();
    assert_eq!(remaining["data"]["tasks"].as_array().unwrap().len(), 3);
}

#[test]
/// 分别注入步骤写入和父任务写入失败，验证步骤、父记录及请求账本回滚后可重试。
fn steps_failure_rolls_back_parent_steps_and_request_then_allows_retry() {
    for trigger in [
        "CREATE TRIGGER reject_steps BEFORE INSERT ON steps WHEN NEW.title = 'replacement' BEGIN SELECT RAISE(ABORT, 'synthetic step failure'); END;",
        "CREATE TRIGGER reject_steps BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'synthetic parent failure'); END;",
    ] {
        let mut service = fixture(true);
        let saved = create(&mut service, "parent");
        let mut args = edit_args(&saved, "original-steps");
        args["steps"] = json!([{"title":"original","completed":true}]);
        let saved = service.call("arclet_replace_steps", args).unwrap()["data"].clone();
        let mut args = edit_args(&saved, "complete-parent");
        args["completed"] = json!(true);
        let completed = service.call("arclet_set_completed", args).unwrap()["data"]["task"].clone();
        let mut args = edit_args(&completed, "replace-fails");
        args["steps"] = json!([{"title":"replacement","completed":false}]);
        service.connection.execute_batch(trigger).unwrap();
        assert_eq!(
            service.call("arclet_replace_steps", args.clone()).unwrap_err().code,
            "STORAGE_ERROR"
        );
        let current = service.call("arclet_get_task", json!({"taskId":saved["id"],"fields":["all"]})).unwrap()["data"].clone();
        assert_eq!(current["updatedAt"], completed["updatedAt"]);
        assert_eq!(current["completedAt"], completed["completedAt"]);
        assert_eq!(current["steps"], saved["steps"]);
        assert_eq!(
            service.connection.query_row(
                "SELECT COUNT(*) FROM agent_requests WHERE request_id = 'replace-fails'",
                [],
                |row| row.get::<_, i64>(0),
            ).unwrap(),
            0
        );
        service.connection.execute_batch("DROP TRIGGER reject_steps").unwrap();
        let replaced = service.call("arclet_replace_steps", args.clone()).unwrap();
        assert_eq!(replaced["replayed"], false);
        assert!(replaced["data"]["completedAt"].is_null());
        assert_eq!(replaced["data"]["steps"][0]["title"], "replacement");
        let replay = service.call("arclet_replace_steps", args).unwrap();
        assert_eq!(replay["replayed"], true);
        assert_eq!(replay["data"], replaced["data"]);
    }
}

#[test]
/// 验证已完成任务用新 requestId 重复设置完成状态时不改变任务版本或再建后继。
fn a_new_completion_request_for_an_already_completed_task_preserves_its_version() {
    let mut service = fixture(true);
    let saved = service.call("arclet_create_task", json!({"requestId":"daily","title":"daily","dueDate":"2026-12-03","repeatRule":{"kind":"daily","interval":1}})).unwrap()["data"].clone();
    let mut args = edit_args(&saved, "finish-once");
    args["completed"] = json!(true);
    let first = service.call("arclet_set_completed", args).unwrap()["data"].clone();
    let mut again = edit_args(&first["task"], "finish-new-request");
    again["completed"] = json!(true);
    let second = service.call("arclet_set_completed", again).unwrap();
    assert_eq!(second["replayed"], false);
    assert_eq!(second["data"]["task"], first["task"]);
    assert!(second["data"]["successor"].is_null());
    assert_eq!(
        service
            .connection
            .query_row("SELECT COUNT(*) FROM tasks", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        2
    );
}
