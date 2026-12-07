//! 同步文档协议、记录级 LWW 合并与内容比较；不读写数据库或远端。

use crate::db::{attachment_file_path, compare_timestamps};
use crate::models::{Attachment, Group, List, Step, Task};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;

pub(super) const FORMAT: &str = "peoples-todo/sync";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncDoc {
    pub format: String,
    pub version: i64,
    pub device_id: String,
    pub updated_at: String,
    pub lists: Vec<List>,
    pub groups: Vec<Group>,
    pub tasks: Vec<Task>,
    pub steps: Vec<Step>,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    pub settings: BTreeMap<String, String>,
    #[serde(default)]
    pub settings_updated_at: String,
    #[serde(default)]
    pub group_tombstones: BTreeMap<String, String>,
}

/// 按时间戳选择较新记录；时间相同或无法区分时保留本地值。
fn pick<'a, T>(local: &'a T, local_at: &str, remote: &'a T, remote_at: &str) -> &'a T {
    if compare_timestamps(remote_at, local_at).is_gt() {
        remote
    } else {
        local
    }
}

/// 按 ID 合并两侧记录并以记录时间戳决定胜者；远端顺序在前，本地独有项追加。
fn merge_map<T: Clone>(
    local: &[T],
    remote: &[T],
    id_of: impl Fn(&T) -> String,
    at_of: impl Fn(&T) -> String,
) -> Vec<T> {
    let mut out: Vec<T> = Vec::new();
    let mut local_map: HashMap<String, &T> = HashMap::new();
    for item in local {
        local_map.insert(id_of(item), item);
    }
    let mut seen: HashMap<String, usize> = HashMap::new();

    for item in remote {
        let id = id_of(item);
        match local_map.get(&id) {
            Some(local_item) => {
                let winner = pick(*local_item, &at_of(local_item), item, &at_of(item));
                seen.insert(id, out.len());
                out.push(winner.clone());
            }
            None => {
                seen.insert(id, out.len());
                out.push(item.clone());
            }
        }
    }
    for item in local {
        let id = id_of(item);
        if !seen.contains_key(&id) {
            out.push(item.clone());
        }
    }
    out
}

/// 合并清单、分组、任务、设置与墓碑；任务胜者决定其步骤集合，附件按删除/创建时间合并，并为缺少默认清单的结果选取有效回退项。
pub fn merge(local: &SyncDoc, remote: &SyncDoc) -> SyncDoc {
    let mut group_tombstones = local.group_tombstones.clone();
    for (id, at) in &remote.group_tombstones {
        let current = group_tombstones.entry(id.clone()).or_default();
        if compare_timestamps(at, current).is_gt() {
            *current = at.clone();
        }
    }
    let mut lists = merge_map(
        &local.lists,
        &remote.lists,
        |l| l.id.clone(),
        |l| l.updated_at.clone(),
    );
    let mut groups = merge_map(
        &local.groups,
        &remote.groups,
        |g| g.id.clone(),
        |g| g.updated_at.clone(),
    );
    groups.retain(|group| !group_tombstones.contains_key(&group.id));
    for list in &mut lists {
        if let Some(at) = list
            .group_id
            .as_ref()
            .and_then(|id| group_tombstones.get(id))
        {
            list.group_id = None;
            if compare_timestamps(at, &list.updated_at).is_gt() {
                list.updated_at = at.clone();
            }
        }
    }
    // A later edit from a stale device can overwrite a default handoff.
    if !lists
        .iter()
        .any(|list| list.deleted_at.is_none() && list.is_default)
    {
        let fallback = lists
            .iter()
            .enumerate()
            .filter(|(_, list)| list.deleted_at.is_none())
            .min_by(|(_, a), (_, b)| {
                a.sort_order
                    .total_cmp(&b.sort_order)
                    .then_with(|| a.id.cmp(&b.id))
            })
            .map(|(index, _)| index);
        if let Some(index) = fallback {
            let at = lists
                .iter()
                .map(|list| &list.updated_at)
                .max_by(|a, b| compare_timestamps(a, b))
                .cloned()
                .unwrap();
            lists[index].is_default = true;
            lists[index].updated_at = at;
        }
    }
    let tasks = merge_map(
        &local.tasks,
        &remote.tasks,
        |t| t.id.clone(),
        |t| t.updated_at.clone(),
    );

    // 步骤跟着任务走：任务由哪一侧胜出，就用那一侧的步骤集合
    let local_steps = group_steps(&local.steps);
    let remote_steps = group_steps(&remote.steps);
    let local_by_id: HashMap<&str, &Task> =
        local.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let remote_by_id: HashMap<&str, &Task> =
        remote.tasks.iter().map(|t| (t.id.as_str(), t)).collect();

    let mut steps: Vec<Step> = Vec::new();
    for task in &tasks {
        let use_remote = match (
            local_by_id.get(task.id.as_str()),
            remote_by_id.get(task.id.as_str()),
        ) {
            (Some(l), Some(r)) => compare_timestamps(&r.updated_at, &l.updated_at).is_gt(),
            (None, Some(_)) => true,
            _ => false,
        };
        let source = if use_remote {
            &remote_steps
        } else {
            &local_steps
        };
        if let Some(set) = source.get(task.id.as_str()) {
            steps.extend(set.iter().cloned());
        }
    }

    // 附件不可变，只有「被移除」会变：用 deleted_at（没删就是 created_at）做 LWW
    let attachments = merge_map(
        &local.attachments,
        &remote.attachments,
        |a| a.id.clone(),
        |a| a.deleted_at.clone().unwrap_or_else(|| a.created_at.clone()),
    );

    let winner = if compare_timestamps(settings_stamp(remote), settings_stamp(local)).is_gt() {
        remote
    } else {
        local
    };
    let settings = winner.settings.clone();
    let settings_updated_at = settings_stamp(winner).to_string();

    SyncDoc {
        format: FORMAT.into(),
        version: 1,
        device_id: local.device_id.clone(),
        updated_at: if compare_timestamps(&remote.updated_at, &local.updated_at).is_gt() {
            remote.updated_at.clone()
        } else {
            local.updated_at.clone()
        },
        lists,
        groups,
        tasks,
        steps,
        attachments,
        settings,
        settings_updated_at,
        group_tombstones,
    }
}

/// 读取设置专属时间戳，兼容旧文档回退到文档时间戳。
pub(super) fn settings_stamp(doc: &SyncDoc) -> &str {
    if doc.settings_updated_at.is_empty() {
        &doc.updated_at
    } else {
        &doc.settings_updated_at
    }
}

/// 按任务 ID 聚合步骤并按排序值排列。
fn group_steps(steps: &[Step]) -> HashMap<&str, Vec<Step>> {
    let mut map: HashMap<&str, Vec<Step>> = HashMap::new();
    for step in steps {
        map.entry(step.task_id.as_str())
            .or_default()
            .push(step.clone());
    }
    for list in map.values_mut() {
        list.sort_by(|a, b| {
            a.sort_order
                .partial_cmp(&b.sort_order)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
    }
    map
}

/// 校验同步文档格式、版本、有效默认清单及附件相对路径，供落库前拒绝不安全数据。
pub(super) fn validate_doc(doc: &SyncDoc) -> Result<(), String> {
    if doc.format != FORMAT || doc.version != 1 {
        return Err("远端文件不是支持的褶隙同步版本".into());
    }
    if !doc
        .lists
        .iter()
        .any(|list| list.deleted_at.is_none() && list.is_default)
    {
        return Err("同步结果没有可用清单，请先恢复一个清单后重试".into());
    }
    for item in &doc.attachments {
        attachment_file_path(Path::new("."), &item.rel_path)?;
    }
    Ok(())
}

/// 内容的规范指纹：忽略 updated_at / device_id，只比真实数据
/// 按稳定顺序序列化同步业务载荷以比较数据内容，排除文档级时间戳和设备 ID。
pub(super) fn payload_key(doc: &SyncDoc) -> String {
    let mut lists = doc.lists.clone();
    lists.sort_by(|a, b| a.id.cmp(&b.id));
    let mut groups = doc.groups.clone();
    groups.sort_by(|a, b| a.id.cmp(&b.id));
    let mut tasks = doc.tasks.clone();
    tasks.sort_by(|a, b| a.id.cmp(&b.id));
    let mut steps = doc.steps.clone();
    steps.sort_by(|a, b| a.id.cmp(&b.id));
    let mut attachments = doc.attachments.clone();
    attachments.sort_by(|a, b| a.id.cmp(&b.id));
    serde_json::json!({
        "lists": lists,
        "groups": groups,
        "tasks": tasks,
        "steps": steps,
        "attachments": attachments,
        "settings": doc.settings,
        "settingsUpdatedAt": doc.settings_updated_at,
        "groupTombstones": doc.group_tombstones,
    })
    .to_string()
}

/// 按任务和清单 ID 与版本时间统计 other 相对 base 新增或变化的记录数。
pub(super) fn count_changes(base: &SyncDoc, other: &SyncDoc) -> usize {
    let mut count = 0;
    let base_tasks: HashMap<&str, &Task> = base.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    for task in &other.tasks {
        match base_tasks.get(task.id.as_str()) {
            Some(old) if old.updated_at == task.updated_at => {}
            _ => count += 1,
        }
    }
    let base_lists: HashMap<&str, &List> = base.lists.iter().map(|l| (l.id.as_str(), l)).collect();
    for list in &other.lists {
        match base_lists.get(list.id.as_str()) {
            Some(old) if old.updated_at == list.updated_at => {}
            _ => count += 1,
        }
    }
    count
}
