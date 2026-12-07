use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// 清单分组（To Do 里叫「组」）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub id: String,
    pub name: String,
    pub sort_order: f64,
    #[serde(default)]
    pub collapsed: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// 清单
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct List {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub emoji: String,
    #[serde(default = "default_color")]
    pub color: String,
    #[serde(default)]
    pub group_id: Option<String>,
    #[serde(default)]
    pub is_default: bool,
    pub sort_order: f64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

/// 反序列化缺少颜色字段的清单时，返回默认的 slate 颜色标识。
fn default_color() -> String {
    "slate".to_string()
}

/// 任务
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub list_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub is_important: bool,
    #[serde(default)]
    pub due_date: Option<String>,
    #[serde(default)]
    pub reminder_at: Option<String>,
    #[serde(default)]
    pub repeat_rule: Option<String>,
    #[serde(default)]
    pub my_day_date: Option<String>,
    /// 「我的一天」内部排序（与清单内排序相互独立）
    #[serde(default)]
    pub my_day_order: f64,
    #[serde(default)]
    pub completed_at: Option<String>,
    #[serde(default)]
    pub series_id: Option<String>,
    pub sort_order: f64,
    #[serde(default)]
    pub flag_source: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

/// 步骤（子任务）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub id: String,
    pub task_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub completed_at: Option<String>,
    pub sort_order: f64,
    pub created_at: String,
}

/// 启动时一次性拉取的全量数据。单机单用户，量级在万条任务以内，
/// 全量进内存让所有视图（含搜索）都在本地即时完成。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub schema_version: i64,
    pub db_path: String,
    pub lists: Vec<List>,
    pub groups: Vec<Group>,
    pub tasks: Vec<Task>,
    pub steps: Vec<Step>,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    pub settings: BTreeMap<String, String>,
}

/// 附件。文件本体在数据目录 `files/` 下，这里只存元数据与相对文件名。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub task_id: String,
    /// 原始文件名（展示用）
    pub name: String,
    /// 字节数
    pub size: i64,
    /// files/ 下的文件名
    pub rel_path: String,
    pub created_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

/// 备份文件 / 导入格式
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub format: String,
    pub version: i64,
    pub exported_at: String,
    #[serde(default)]
    pub lists: Vec<List>,
    #[serde(default)]
    pub groups: Vec<Group>,
    #[serde(default)]
    pub tasks: Vec<Task>,
    #[serde(default)]
    pub steps: Vec<Step>,
    #[serde(default)]
    pub settings: BTreeMap<String, String>,
}
