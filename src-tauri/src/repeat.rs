//! Mirrors src/data/repeat.ts; both implementations share regression fixtures.
use chrono::{Datelike, Days, Duration, Months, NaiveDate, NaiveDateTime};
use serde_json::Value;
type Result<T> = std::result::Result<T, String>;

fn parse_date(text: &str) -> Result<NaiveDate> {
    NaiveDate::parse_from_str(text, "%Y-%m-%d")
        .ok()
        .filter(|date| {
            (100..=9999).contains(&date.year()) && date.format("%Y-%m-%d").to_string() == text
        })
        .ok_or_else(|| "日期必须是有效的 YYYY-MM-DD，年份为 0100–9999".into())
}
pub(crate) fn next_occurrence(rule: &Value, from: &str) -> Result<Option<String>> {
    let base = parse_date(from)?;
    let interval = rule["interval"].as_u64().unwrap_or(1).clamp(1, 99);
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
