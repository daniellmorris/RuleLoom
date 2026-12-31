pub const INPUT_TYPE: &str = "@NAME@";

#[cfg(feature = "metadata")]
pub fn input() -> serde_json::Value {
    serde_json::json!({
        "type": INPUT_TYPE,
        "triggerParameters": [{"name": "flow", "type": "flow", "required": true}]
    })
}

#[cfg(feature = "metadata")]
pub fn example_input() -> serde_json::Value {
    serde_json::json!({"type": INPUT_TYPE, "triggers": [{"flow": "plugin-event"}]})
}
