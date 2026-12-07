//! Mirrors src/data/repeat.ts; both implementations share regression fixtures.
use chrono::{Datelike, Days, Duration, Months, NaiveDate, NaiveDateTime};
use serde_json::Value;
type Result<T> = std::result::Result<T, String>;

/// 严格解析 YYYY-MM-DD 日期，只接受 0100 至 9999 年且格式化后与输入完全一致的值。
fn parse_date(text: &str) -> Result<NaiveDate> {
    NaiveDate::parse_from_str(text, "%Y-%m-%d")
        .ok()
        .filter(|date| {
            (100..=9999).contains(&date.year()) && date.format("%Y-%m-%d").to_string() == text
        })
        .ok_or_else(|| "日期必须是有效的 YYYY-MM-DD，年份为 0100–9999".into())
}
/// 校验持久化重复规则的字段、种类、间隔及可选星期和截止日，不进行类型转换或补默认值。
/// Validate persisted rules without coercion or defaults, matching the Agent contract.
pub(crate) fn validate_rule(rule: &Value) -> Result<()> {
    let invalid = || {
        String::from(
            "已有重复规则不符合接口契约；先修改或清除 repeatRule，避免按不同规则生成后续任务",
        )
    };
    let fields = rule.as_object().ok_or_else(invalid)?;
    if fields
        .keys()
        .any(|key| !matches!(key.as_str(), "kind" | "interval" | "weekdays" | "endDate"))
        || !matches!(
            rule["kind"].as_str(),
            Some("daily" | "weekdays" | "weekly" | "monthly" | "yearly" | "custom")
        )
        || !rule["interval"]
            .as_u64()
            .is_some_and(|interval| (1..=99).contains(&interval))
    {
        return Err(invalid());
    }
    if let Some(value) = fields.get("weekdays") {
        let days = value.as_array().ok_or_else(invalid)?;
        let mut seen = [false; 7];
        if days.len() > 7 {
            return Err(invalid());
        }
        for value in days {
            let day = value.as_u64().filter(|day| *day <= 6).ok_or_else(invalid)? as usize;
            if seen[day] {
                return Err(invalid());
            }
            seen[day] = true;
        }
    }
    if let Some(value) = fields.get("endDate").filter(|value| !value.is_null()) {
        parse_date(value.as_str().ok_or_else(invalid)?).map_err(|_| invalid())?;
    }
    Ok(())
}

/// 校验重复规则后计算基准日期之后的下一次日期；超过截止日返回 None，日期越界返回错误。
/// 周规则按指定星期及周间隔推进，月年规则使用日历月份运算。
pub(crate) fn next_occurrence(rule: &Value, from: &str) -> Result<Option<String>> {
    validate_rule(rule)?;
    let base = parse_date(from)?;
    // validate_rule guarantees a present, integral interval in the supported range.
    let interval = rule["interval"].as_u64().unwrap();
    let next: Option<NaiveDate> = match rule["kind"].as_str() {
        Some("daily" | "custom") => base.checked_add_days(Days::new(interval)),
        Some("weekdays") => {
            let distance = match base.weekday().number_from_monday() {
                5 => 3,
                6 => 2,
                _ => 1,
            };
            base.checked_add_days(Days::new(distance))
        }
        Some("weekly") => {
            let mut days: Vec<u64> = rule["weekdays"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_u64)
                .filter(|day| *day <= 6)
                .map(|day| (day + 6) % 7)
                .collect();
            days.sort_unstable();
            days.dedup();
            let current = base.weekday().num_days_from_monday() as u64;
            let delta = days
                .iter()
                .find(|day| **day > current)
                .map(|day| day - current)
                .unwrap_or_else(|| {
                    7 * interval + days.first().copied().unwrap_or(current) - current
                });
            base.checked_add_days(Days::new(delta))
        }
        Some("monthly") => base.checked_add_months(Months::new(interval as u32)),
        Some("yearly") => base.checked_add_months(Months::new(interval as u32 * 12)),
        _ => {
            return Err(String::from(
                "已有重复规则不受支持；先修改或清除 repeatRule",
            ))
        }
    };
    let next = next
        .filter(|date| date.year() <= 9999)
        .ok_or_else(|| String::from("下一次重复日期超出支持范围"))?;
    if let Some(end) = rule["endDate"].as_str() {
        if next > parse_date(end)? {
            return Ok(None);
        }
    }
    Ok(Some(next.format("%Y-%m-%d").to_string()))
}

/// 按两次截止日期的天数差平移提醒并保留时分，无提醒时返回 None。
/// 严格校验日期、时分格式及年份范围，输入损坏或平移越界时返回错误。
pub(crate) fn shift_reminder(
    reminder: &Option<String>,
    from: &str,
    to: &str,
) -> Result<Option<String>> {
    let Some(reminder) = reminder else {
        return Ok(None);
    };
    let (day, time) = reminder
        .split_once('T')
        .ok_or_else(|| String::from("已有提醒格式无效"))?;
    let delta = (parse_date(to)? - parse_date(from)?).num_days();
    let shifted = parse_date(day)?
        .checked_add_signed(Duration::days(delta))
        .filter(|date| (100..=9999).contains(&date.year()))
        .ok_or_else(|| String::from("下一次提醒超出支持范围"))?;
    let value = format!("{}T{time}", shifted.format("%Y-%m-%d"));
    let parsed = NaiveDateTime::parse_from_str(&value, "%Y-%m-%dT%H:%M")
        .map_err(|_| "已有提醒格式无效".to_string())?;
    if parsed.format("%Y-%m-%dT%H:%M").to_string() != value {
        return Err("已有提醒格式无效".into());
    }
    Ok(Some(value))
}
