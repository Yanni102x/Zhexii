//! Shared recurrence calculation, with agent error mapping.
use super::{AgentError, Result};
use serde_json::Value;

pub(super) fn next_occurrence(rule: &Value, from: &str) -> Result<Option<String>> {
    crate::repeat::next_occurrence(rule, from).map_err(|error| AgentError::invalid(&error))
}

pub(super) fn shift_reminder(
    reminder: &Option<String>,
    from: &str,
    to: &str,
) -> Result<Option<String>> {
    crate::repeat::shift_reminder(reminder, from, to).map_err(|error| AgentError::invalid(&error))
}
