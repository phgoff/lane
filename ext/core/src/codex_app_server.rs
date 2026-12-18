//! Native Codex CLI (`codex app-server --stdio`) protocol driver for catalog probing and turns.
use crate::acp::{
    extract_cost, first_num, handle_tool_update, relativize_for_permission, relativize_tool_path,
    AcpConfigChoice, AcpConfigSelect, AcpProtocolContext, AcpTurnStatus, PermissionDecision,
    ThinkStreamFilter, TurnEvent, TurnUpdateState,
};
use crate::acp_process::{
    evaluate_permission, normalize_prefixed_model, record_error, request_permission, with_turn,
    SteeringChannel, SteeringProtocol,
};
use crate::acp_wire::{Id, Location, ToolUpdate};
use serde_json::{json, Map, Value};
use std::collections::{HashSet, VecDeque};
use std::io::{BufRead, Write};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

const MAX_MODEL_PAGES: usize = 16;

#[derive(Clone, Debug)]
pub(crate) struct CodexSession {
    pub(crate) thread_id: String,
    pub(crate) next_rpc_id: u64,
}

fn write_json_line(writer: &mut impl Write, payload: &Value) -> Result<(), String> {
    let mut bytes =
        serde_json::to_vec(payload).map_err(|e| format!("Encode Codex RPC frame: {e}"))?;
    bytes.push(b'\n');
    writer
        .write_all(&bytes)
        .and_then(|_| writer.flush())
        .map_err(|e| format!("Write Codex stdin: {e}"))
}

fn send_request(
    writer: &mut impl Write,
    id: u64,
    method: &str,
    params: Value,
) -> Result<(), String> {
    write_json_line(
        writer,
        &json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
    )
}

fn send_notification(writer: &mut impl Write, method: &str, params: Value) -> Result<(), String> {
    write_json_line(
        writer,
        &json!({ "jsonrpc": "2.0", "method": method, "params": params }),
    )
}

fn send_reply(writer: &mut impl Write, id: &Id, result: Value) -> Result<(), String> {
    write_json_line(
        writer,
        &json!({ "jsonrpc": "2.0", "id": id, "result": result }),
    )
}

fn send_error_reply(
    writer: &mut impl Write,
    id: &Id,
    code: i64,
    message: &str,
) -> Result<(), String> {
    write_json_line(
        writer,
        &json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
    )
}

fn parse_rpc_id(value: &Value) -> Option<Id> {
    match value {
        Value::Number(n) => n.as_i64().map(Id::Number),
        Value::String(s) => Some(Id::Text(s.clone())),
        _ => None,
    }
}

fn format_effort_label(effort: &str) -> String {
    match effort.trim().to_ascii_lowercase().as_str() {
        "none" => "None".into(),
        "minimal" => "Minimal".into(),
        "low" => "Low".into(),
        "medium" => "Medium".into(),
        "high" => "High".into(),
        "xhigh" => "Extra".into(),
        "max" => "Max".into(),
        "ultra" => "Ultra".into(),
        other => {
            let mut chars = other.chars();
            chars.next().map_or_else(String::new, |first| {
                format!("{}{}", first.to_ascii_uppercase(), chars.as_str())
            })
        }
    }
}

fn read_reply_for_id<R: BufRead>(reader: &mut R, expected_id: u64) -> Result<Value, String> {
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("Codex app-server read failed: {e}"))?;
        if n == 0 {
            return Err(format!(
                "Codex app-server closed stdout before replying to id {expected_id}"
            ));
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        let msg: Value = serde_json::from_str(trimmed)
            .map_err(|e| format!("Invalid Codex app-server JSON: {e}"))?;
        if msg.get("method").is_some() {
            continue;
        }
        if msg.get("id").and_then(Value::as_u64) != Some(expected_id) {
            continue;
        }
        if let Some(err) = msg.get("error") {
            let detail = err
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| err.to_string());
            return Err(format!("Codex app-server error: {detail}"));
        }
        return msg
            .get("result")
            .cloned()
            .ok_or_else(|| "Codex app-server reply omitted result".to_string());
    }
}

fn initialize_params() -> Value {
    json!({
        "clientInfo": { "name": "lane", "version": env!("CARGO_PKG_VERSION") },
        "capabilities": { "experimentalApi": true }
    })
}

fn push_model_efforts(
    entry: &Value,
    seen: &mut HashSet<String>,
    efforts: &mut Vec<AcpConfigChoice>,
) {
    let Some(items) = entry.get("supportedReasoningEfforts").and_then(Value::as_array) else {
        return;
    };
    for item in items {
        let Some(raw) = item
            .get("reasoningEffort")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
        else {
            continue;
        };
        if seen.insert(raw.to_ascii_lowercase()) {
            efforts.push(AcpConfigChoice {
                value: raw.to_string(),
                name: format_effort_label(raw),
            });
        }
    }
}

fn selects_from_codex_models(raw_models: &[Value]) -> Vec<AcpConfigSelect> {
    let mut models = Vec::new();
    let mut seen_models = HashSet::new();
    let mut current_model: Option<String> = None;
    let mut default_entry: Option<&Value> = None;
    let mut default_effort: Option<String> = None;

    for entry in raw_models {
        if entry.get("hidden").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let Some(value) = entry
            .get("model")
            .or_else(|| entry.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
        else {
            continue;
        };
        if !seen_models.insert(value.to_ascii_lowercase()) {
            continue;
        }
        let name = entry
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .unwrap_or(value)
            .to_string();
        let is_default = entry
            .get("isDefault")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if is_default && current_model.is_none() {
            current_model = Some(value.to_string());
            default_entry = Some(entry);
            default_effort = entry
                .get("defaultReasoningEffort")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string);
        }
        models.push(AcpConfigChoice {
            value: value.to_string(),
            name,
        });
    }

    if models.is_empty() {
        return Vec::new();
    }

    let mut seen_efforts = HashSet::new();
    let mut efforts = Vec::new();
    if let Some(entry) = default_entry {
        push_model_efforts(entry, &mut seen_efforts, &mut efforts);
    }
    for entry in raw_models {
        if !entry.get("hidden").and_then(Value::as_bool).unwrap_or(false) {
            push_model_efforts(entry, &mut seen_efforts, &mut efforts);
        }
    }

    let mut selects = vec![AcpConfigSelect {
        id: "model".into(),
        name: "Model".into(),
        category: "model".into(),
        current: current_model.unwrap_or_else(|| models[0].value.clone()),
        options: models,
    }];

    if !efforts.is_empty() {
        let current = default_effort
            .filter(|d| efforts.iter().any(|e| e.value.eq_ignore_ascii_case(d)))
            .unwrap_or_else(|| efforts[0].value.clone());
        selects.push(AcpConfigSelect {
            id: "reasoning_effort".into(),
            name: "Reasoning Effort".into(),
            category: "thought_level".into(),
            current,
            options: efforts,
        });
    }

    selects
}

/// Probes a `codex app-server --stdio` process via `initialize` + `model/list`.
pub(crate) fn probe_codex_stream<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
) -> Result<Vec<AcpConfigSelect>, String> {
    send_request(writer, 1, "initialize", initialize_params())?;
    let _ = read_reply_for_id(reader, 1)?;
    send_notification(writer, "initialized", json!({}))?;

    let mut raw_models = Vec::new();
    let mut cursor: Option<String> = None;

    for next_id in (2u64..).take(MAX_MODEL_PAGES) {
        let mut params = Map::new();
        params.insert("includeHidden".into(), Value::Bool(false));
        if let Some(ref c) = cursor {
            params.insert("cursor".into(), Value::String(c.clone()));
        }
        send_request(writer, next_id, "model/list", Value::Object(params))?;
        let result = read_reply_for_id(reader, next_id)?;

        if let Some(data) = result.get("data").and_then(Value::as_array) {
            raw_models.extend(data.iter().cloned());
        }
        cursor = result
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|c| !c.is_empty())
            .map(str::to_string);
        if cursor.is_none() {
            break;
        }
    }

    Ok(selects_from_codex_models(&raw_models))
}

pub(crate) fn build_codex_mcp_config(mcp_servers: &Value) -> Option<Value> {
    let servers = mcp_servers.as_array()?;
    let mut cfg = Map::new();
    for server in servers {
        let Some(name) = server
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
        else {
            continue;
        };
        if let Some(url) = server
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|u| !u.is_empty())
        {
            cfg.insert(format!("mcp_servers.{name}.url"), Value::String(url.into()));
            if let Some(headers) = server.get("headers").and_then(Value::as_array) {
                let mut hdr_map = Map::new();
                for h in headers {
                    if let (Some(k), Some(v)) = (
                        h.get("name").and_then(Value::as_str),
                        h.get("value").and_then(Value::as_str),
                    ) {
                        hdr_map.insert(k.to_string(), Value::String(v.to_string()));
                    }
                }
                if !hdr_map.is_empty() {
                    cfg.insert(
                        format!("mcp_servers.{name}.http_headers"),
                        Value::Object(hdr_map),
                    );
                }
            }
        } else if let Some(command) = server
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|c| !c.is_empty())
        {
            cfg.insert(
                format!("mcp_servers.{name}.command"),
                Value::String(command.into()),
            );
            if let Some(args) = server.get("args").and_then(Value::as_array) {
                if !args.is_empty() {
                    cfg.insert(format!("mcp_servers.{name}.args"), Value::Array(args.clone()));
                }
            }
            if let Some(env_list) = server.get("env").and_then(Value::as_array) {
                let mut env_map = Map::new();
                for e in env_list {
                    if let (Some(k), Some(v)) = (
                        e.get("name").and_then(Value::as_str),
                        e.get("value").and_then(Value::as_str),
                    ) {
                        env_map.insert(k.to_string(), Value::String(v.to_string()));
                    }
                }
                if !env_map.is_empty() {
                    cfg.insert(
                        format!("mcp_servers.{name}.env"),
                        Value::Object(env_map),
                    );
                }
            }
        }
    }
    (!cfg.is_empty()).then_some(Value::Object(cfg))
}

fn effective_model_for(ctx: &AcpProtocolContext<'_>) -> Option<String> {
    let raw = ctx
        .selection
        .model
        .as_deref()
        .or(ctx.configured_model)
        .map(str::trim)
        .filter(|m| !m.is_empty() && !m.eq_ignore_ascii_case("default") && *m != "codex/default")?;
    Some(match ctx.model_prefix {
        Some(prefix) => normalize_prefixed_model(raw, prefix),
        None => raw.to_string(),
    })
}

fn effective_effort_for(ctx: &AcpProtocolContext<'_>) -> Option<String> {
    ctx.selection
        .effort
        .as_deref()
        .map(str::trim)
        .filter(|e| !e.is_empty() && !e.eq_ignore_ascii_case("default"))
        .map(str::to_string)
}

fn map_codex_item_status(raw: Option<&str>, started: bool) -> &'static str {
    match raw.unwrap_or(if started { "inProgress" } else { "completed" }) {
        "inProgress" => "in_progress",
        "failed" | "declined" => "failed",
        _ => "completed",
    }
}

fn extract_codex_token_usage(params: &Value) -> Option<Value> {
    let usage = params.get("tokenUsage")?.as_object()?;
    let mut out = Map::new();
    if let Some(total) = usage.get("total").and_then(Value::as_object) {
        if let Some(v) = first_num(total, &["inputTokens"], false) {
            out.insert("inputTokens".into(), json!(v));
        }
        if let Some(v) = first_num(total, &["outputTokens"], false) {
            out.insert("outputTokens".into(), json!(v));
        }
        if let Some(v) = first_num(total, &["cachedInputTokens"], false) {
            out.insert("cachedReadTokens".into(), json!(v));
        }
        if let Some(v) = first_num(total, &["cacheWriteInputTokens"], true) {
            out.insert("cachedWriteTokens".into(), json!(v));
        }
        if let Some(v) = first_num(total, &["reasoningOutputTokens"], true) {
            out.insert("thoughtTokens".into(), json!(v));
        }
        if let Some(v) = first_num(total, &["totalTokens"], false) {
            out.insert("totalTokens".into(), json!(v));
        }
    }
    if let Some(last) = usage.get("last").and_then(Value::as_object) {
        let last_in = first_num(last, &["inputTokens"], false).unwrap_or(0.0);
        let last_cached = first_num(last, &["cachedInputTokens"], false).unwrap_or(0.0);
        let last_total = first_num(last, &["totalTokens"], false).unwrap_or(0.0);
        let ctx_used = if last_in > 0.0 || last_cached > 0.0 {
            if last_total > 0.0 && last_in >= last_cached && last_in <= last_total {
                last_in
            } else {
                last_in + last_cached
            }
        } else {
            last_total
        };
        if ctx_used > 0.0 {
            out.insert("contextUsed".into(), json!(ctx_used));
        }
    }
    if let Some(window) = first_num(usage, &["modelContextWindow"], true) {
        out.insert("contextSize".into(), json!(window));
    }
    if let Some(cost) = extract_cost(usage) {
        out.insert("cost".into(), cost);
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

fn permission_path_for_codex(raw: &str, cwd: &str) -> String {
    relativize_for_permission(raw, cwd)
}

fn build_user_input_form_request(thread_id: &str, params: &Value) -> Option<(Value, Vec<String>)> {
    let questions = params.get("questions")?.as_array()?;
    if questions.is_empty() {
        return None;
    }
    let mut properties = Map::new();
    let mut required = Vec::new();
    let mut ids = Vec::new();
    let mut title = String::new();

    for q in questions {
        let Some(qid) = q.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        let prompt = q.get("question").and_then(Value::as_str).unwrap_or(qid);
        let header = q.get("header").and_then(Value::as_str).unwrap_or(qid);
        if title.is_empty() {
            title = prompt.to_string();
        }
        let mut prop = Map::new();
        prop.insert("type".into(), json!("string"));
        prop.insert("title".into(), json!(header));
        prop.insert("description".into(), json!(prompt));
        if let Some(options) = q.get("options").and_then(Value::as_array).filter(|o| !o.is_empty())
        {
            let one_of: Vec<Value> = options
                .iter()
                .filter_map(|opt| {
                    let label = opt.get("label")?.as_str()?;
                    let desc = opt.get("description").and_then(Value::as_str);
                    let mut obj = Map::new();
                    obj.insert("const".into(), json!(label));
                    obj.insert("title".into(), json!(label));
                    if let Some(d) = desc.filter(|d| !d.is_empty()) {
                        obj.insert("description".into(), json!(d));
                    }
                    Some(Value::Object(obj))
                })
                .collect();
            if !one_of.is_empty() && !q.get("isOther").and_then(Value::as_bool).unwrap_or(false) {
                prop.insert("oneOf".into(), Value::Array(one_of));
            }
        }
        properties.insert(qid.to_string(), Value::Object(prop));
        required.push(json!(qid));
        ids.push(qid.to_string());
    }

    if ids.is_empty() {
        return None;
    }

    let form = json!({
        "sessionId": thread_id,
        "mode": "form",
        "message": title,
        "requestedSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
        }
    });
    Some((form, ids))
}

fn convert_form_answer_to_user_input(answer: &Value, ids: &[String]) -> Value {
    let mut answers = Map::new();
    if answer.get("action").and_then(Value::as_str) == Some("accept") {
        if let Some(content) = answer.get("content").and_then(Value::as_object) {
            for qid in ids {
                if let Some(val) = content.get(qid) {
                    let vals: Vec<Value> = match val {
                        Value::String(s) => vec![Value::String(s.clone())],
                        Value::Array(arr) => arr
                            .iter()
                            .filter_map(|v| v.as_str().map(|s| Value::String(s.to_string())))
                            .collect(),
                        other => vec![Value::String(other.to_string())],
                    };
                    answers.insert(qid.clone(), json!({ "answers": vals }));
                }
            }
        }
    }
    json!({ "answers": answers })
}

struct CodexTurnState {
    think_filter: ThinkStreamFilter,
    update_state: TurnUpdateState,
    streamed_agent_items: HashSet<String>,
    streamed_reasoning_items: HashSet<String>,
    emitted_compaction_item: bool,
    pending_error: Option<String>,
    steering_registered: bool,
}

impl CodexTurnState {
    fn new() -> Self {
        Self {
            think_filter: ThinkStreamFilter::default(),
            update_state: TurnUpdateState::default(),
            streamed_agent_items: HashSet::new(),
            streamed_reasoning_items: HashSet::new(),
            emitted_compaction_item: false,
            pending_error: None,
            steering_registered: false,
        }
    }

    fn flush_think(&mut self, ctx: &AcpProtocolContext<'_>) {
        let (visible, thought) = self.think_filter.flush();
        if !visible.is_empty() || !thought.is_empty() {
            with_turn(ctx.turns, ctx.turn_id, |rt| {
                if !thought.is_empty() {
                    rt.emit(ctx.turn_id, TurnEvent::Thought(thought));
                }
                if !visible.is_empty() {
                    rt.emit(ctx.turn_id, TurnEvent::Text(visible));
                }
            });
        }
    }

    fn register_steering(
        &mut self,
        ctx: &AcpProtocolContext<'_>,
        thread_id: &str,
        codex_turn_id: &str,
    ) {
        if !ctx.interactive || self.steering_registered || codex_turn_id.is_empty() {
            return;
        }
        if let Some(stdin) = ctx.steering_stdin.as_ref() {
            with_turn(ctx.turns, ctx.turn_id, |turn| {
                turn.steering = Some(
                    SteeringChannel::new(
                        thread_id.to_string(),
                        stdin.clone(),
                        SteeringProtocol::CodexTurnSteer,
                        Arc::new(Mutex::new(VecDeque::new())),
                    )
                    .with_expected_turn(codex_turn_id.to_string()),
                );
            });
        }
        self.steering_registered = true;
    }
}

fn emit_codex_item_event(
    ctx: &AcpProtocolContext<'_>,
    item: &Value,
    started: bool,
    state: &mut CodexTurnState,
) {
    let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
    let item_id = item
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    match item_type {
        "agentMessage" if !started => {
            if !state.streamed_agent_items.contains(&item_id) {
                if let Some(text) = item
                    .get("text")
                    .and_then(Value::as_str)
                    .filter(|t| !t.is_empty())
                {
                    let (visible, thought) = state.think_filter.push(text);
                    with_turn(ctx.turns, ctx.turn_id, |rt| {
                        if !thought.is_empty() {
                            rt.emit(ctx.turn_id, TurnEvent::Thought(thought));
                        }
                        if !visible.is_empty() {
                            rt.emit(ctx.turn_id, TurnEvent::Text(visible));
                        }
                    });
                }
            }
        }
        "reasoning" if !started => {
            if !state.streamed_reasoning_items.contains(&item_id) {
                let mut parts = Vec::new();
                for key in ["summary", "content"] {
                    if let Some(arr) = item.get(key).and_then(Value::as_array) {
                        for entry in arr {
                            if let Some(s) = entry.as_str().filter(|s| !s.trim().is_empty()) {
                                parts.push(s);
                            }
                        }
                    }
                }
                if !parts.is_empty() {
                    let text = parts.join("\n");
                    with_turn(ctx.turns, ctx.turn_id, |rt| {
                        rt.emit(ctx.turn_id, TurnEvent::Thought(text));
                    });
                }
            }
        }
        "contextCompaction" => {
            state.emitted_compaction_item = true;
            with_turn(ctx.turns, ctx.turn_id, |rt| {
                rt.emit(
                    ctx.turn_id,
                    TurnEvent::Compaction {
                        status: if started { "in_progress" } else { "completed" }.into(),
                        summary: None,
                        meta: None,
                    },
                );
            });
        }
        "commandExecution" => {
            let command = item
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("command")
                .to_string();
            let status = map_codex_item_status(item.get("status").and_then(Value::as_str), started);
            let update = ToolUpdate {
                tool_call_id: Some(item_id),
                name: Some("commandExecution".into()),
                kind: Some("execute".into()),
                status: Some(status.into()),
                title: Some(command.clone()),
                path: None,
                locations: Vec::new(),
                raw_input: Some(json!({ "command": command })),
                content: None,
                raw_output: item.get("aggregatedOutput").filter(|v| !v.is_null()).cloned(),
            };
            with_turn(ctx.turns, ctx.turn_id, |rt| {
                handle_tool_update(rt, ctx.turn_id, ctx.cwd, &update, started, &mut state.update_state);
            });
        }
        "fileChange" => {
            let changes = item
                .get("changes")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let paths: Vec<String> = changes
                .iter()
                .filter_map(|c| c.get("path").and_then(Value::as_str).map(str::to_string))
                .collect();
            let locations: Vec<Location> = paths
                .iter()
                .map(|p| Location {
                    path: Some(p.clone()),
                })
                .collect();
            let title = paths
                .first()
                .map(|p| format!("Edit {}", relativize_tool_path(p, ctx.cwd)))
                .unwrap_or_else(|| "Edit files".into());
            let status = map_codex_item_status(item.get("status").and_then(Value::as_str), started);
            let update = ToolUpdate {
                tool_call_id: Some(item_id),
                name: Some("fileChange".into()),
                kind: Some("edit".into()),
                status: Some(status.into()),
                title: Some(title),
                path: paths.first().cloned(),
                locations,
                raw_input: None,
                content: None,
                raw_output: None,
            };
            with_turn(ctx.turns, ctx.turn_id, |rt| {
                handle_tool_update(rt, ctx.turn_id, ctx.cwd, &update, started, &mut state.update_state);
                if status == "completed" && paths.len() > 1 {
                    for extra in &paths[1..] {
                        let rel = relativize_tool_path(extra, ctx.cwd);
                        if !rel.is_empty() && rel != "." {
                            rt.emit(ctx.turn_id, TurnEvent::Change(rel));
                        }
                    }
                }
            });
        }
        "mcpToolCall" => {
            let server = item.get("server").and_then(Value::as_str).unwrap_or("mcp");
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or("tool");
            let status = map_codex_item_status(item.get("status").and_then(Value::as_str), started);
            let content = item
                .get("result")
                .and_then(|r| r.get("content"))
                .and_then(Value::as_array)
                .cloned();
            let raw_output = item
                .get("result")
                .filter(|v| !v.is_null())
                .cloned()
                .or_else(|| item.get("error").filter(|v| !v.is_null()).cloned());
            let update = ToolUpdate {
                tool_call_id: Some(item_id),
                name: Some(format!("mcp__{server}__{tool}")),
                kind: Some("tool".into()),
                status: Some(status.into()),
                title: Some(tool.to_string()),
                path: None,
                locations: Vec::new(),
                raw_input: item.get("arguments").filter(|v| !v.is_null()).cloned(),
                content,
                raw_output,
            };
            with_turn(ctx.turns, ctx.turn_id, |rt| {
                handle_tool_update(rt, ctx.turn_id, ctx.cwd, &update, started, &mut state.update_state);
            });
        }
        "webSearch" => {
            let query = item
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or("web search");
            let update = ToolUpdate {
                tool_call_id: Some(item_id),
                name: Some("web_search".into()),
                kind: Some("search".into()),
                status: Some(if started { "in_progress" } else { "completed" }.into()),
                title: Some(format!("Search: {query}")),
                path: None,
                locations: Vec::new(),
                raw_input: Some(json!({ "query": query })),
                content: None,
                raw_output: None,
            };
            with_turn(ctx.turns, ctx.turn_id, |rt| {
                handle_tool_update(rt, ctx.turn_id, ctx.cwd, &update, started, &mut state.update_state);
            });
        }
        "imageView" => {
            let path = item.get("path").and_then(Value::as_str).unwrap_or("");
            let update = ToolUpdate {
                tool_call_id: Some(item_id),
                name: Some("view_image".into()),
                kind: Some("read".into()),
                status: Some(if started { "in_progress" } else { "completed" }.into()),
                title: Some(format!("View {}", relativize_tool_path(path, ctx.cwd))),
                path: (!path.is_empty()).then(|| path.to_string()),
                locations: Vec::new(),
                raw_input: None,
                content: None,
                raw_output: None,
            };
            with_turn(ctx.turns, ctx.turn_id, |rt| {
                handle_tool_update(rt, ctx.turn_id, ctx.cwd, &update, started, &mut state.update_state);
            });
        }
        _ => {}
    }
}

fn is_codex_approval_elicitation(params: &Value) -> bool {
    if params
        .get("_meta")
        .and_then(|m| m.get("codex_approval_kind"))
        .is_some()
    {
        return true;
    }
    params.get("mode").and_then(Value::as_str) == Some("form")
        && params
            .get("requestedSchema")
            .and_then(|s| s.get("properties"))
            .and_then(Value::as_object)
            .is_some_and(Map::is_empty)
}

fn codex_elicitation_tool_name(params: &Value) -> String {
    let server = params
        .get("serverName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let tool = params
        .get("_meta")
        .and_then(|m| m.get("tool_name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (server, tool) {
        (Some(s), Some(t)) => format!("{s}:{t}"),
        (None, Some(t)) => t.to_string(),
        (Some(s), None) => s.to_string(),
        (None, None) => "mcp_tool_call".to_string(),
    }
}

fn pick_codex_approval_option(options: &[Value], allow: bool) -> Option<String> {
    let labels: Vec<&str> = options
        .iter()
        .filter_map(|opt| opt.get("label").and_then(Value::as_str))
        .filter(|l| !l.trim().is_empty())
        .collect();
    if labels.is_empty() {
        return None;
    }
    if allow {
        let is_deny = |l: &str| {
            let lower = l.to_ascii_lowercase();
            lower.contains("deny")
                || lower.contains("decline")
                || lower.contains("cancel")
                || lower.contains("reject")
        };
        labels
            .iter()
            .copied()
            .find(|l| {
                let lower = l.to_ascii_lowercase();
                !is_deny(l)
                    && (lower.contains("session")
                        || lower.contains("don't ask")
                        || lower.contains("always"))
            })
            .or_else(|| {
                labels.iter().copied().find(|l| {
                    let lower = l.to_ascii_lowercase();
                    !is_deny(l) && (lower.contains("approve") || lower.contains("allow"))
                })
            })
            .or_else(|| labels.iter().copied().find(|l| !is_deny(l)))
            .map(str::to_string)
    } else {
        labels
            .iter()
            .copied()
            .find(|l| {
                let lower = l.to_ascii_lowercase();
                lower.contains("deny")
                    || lower.contains("decline")
                    || lower.contains("cancel")
                    || lower.contains("reject")
            })
            .map(str::to_string)
    }
}

fn try_auto_approve_user_input(ctx: &AcpProtocolContext<'_>, params: &Value) -> Option<Value> {
    let questions = params.get("questions")?.as_array()?;
    if questions.is_empty()
        || !questions.iter().all(|q| {
            q.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| id.starts_with("mcp_tool_call_approval"))
        })
    {
        return None;
    }
    let tool_name = questions
        .first()
        .and_then(|q| q.get("header").or_else(|| q.get("question")))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("mcp_tool_call");
    let decision = evaluate_permission(tool_name, None, ctx.auto_approve)?;
    with_turn(ctx.turns, ctx.turn_id, |rt| {
        rt.emit(
            ctx.turn_id,
            TurnEvent::PolicyDecision {
                tool_name: tool_name.to_string(),
                decision,
            },
        );
    });
    let allow = matches!(
        decision,
        PermissionDecision::AllowOnce | PermissionDecision::AllowAlways
    );
    let mut answers = Map::new();
    for q in questions {
        let Some(qid) = q.get("id").and_then(Value::as_str) else {
            continue;
        };
        let chosen = q
            .get("options")
            .and_then(Value::as_array)
            .and_then(|opts| pick_codex_approval_option(opts, allow))
            .unwrap_or_else(|| if allow { "Approve Once" } else { "Decline" }.to_string());
        answers.insert(qid.to_string(), json!({ "answers": [chosen] }));
    }
    Some(json!({ "answers": answers }))
}

fn handle_codex_server_request<W: Write>(
    writer: &mut W,
    ctx: &AcpProtocolContext<'_>,
    thread_id: &str,
    id: &Id,
    method: &str,
    params: &Value,
) -> Result<(), AcpTurnStatus> {
    match method {
        "item/commandExecution/requestApproval" => {
            let tool_name = params
                .get("command")
                .and_then(Value::as_str)
                .filter(|c| !c.trim().is_empty())
                .unwrap_or("commandExecution");
            let decision = request_permission(ctx, id, tool_name, None)?;
            let wire_decision = match decision {
                PermissionDecision::AllowOnce => "accept",
                PermissionDecision::AllowAlways => "acceptForSession",
                PermissionDecision::Deny => "decline",
            };
            send_reply(writer, id, json!({ "decision": wire_decision }))
                .map_err(|err| {
                    record_error(ctx.turns, ctx.turn_id, err);
                    AcpTurnStatus::Failed
                })
        }
        "item/fileChange/requestApproval" => {
            let target = params
                .get("grantRoot")
                .and_then(Value::as_str)
                .filter(|p| !p.trim().is_empty())
                .map(|p| permission_path_for_codex(p, ctx.cwd));
            let decision = request_permission(ctx, id, "fileChange", target.as_deref())?;
            let wire_decision = match decision {
                PermissionDecision::AllowOnce => "accept",
                PermissionDecision::AllowAlways => "acceptForSession",
                PermissionDecision::Deny => "decline",
            };
            send_reply(writer, id, json!({ "decision": wire_decision }))
                .map_err(|err| {
                    record_error(ctx.turns, ctx.turn_id, err);
                    AcpTurnStatus::Failed
                })
        }
        "item/permissions/requestApproval" => {
            let decision = request_permission(ctx, id, "permissions", None)?;
            let reply = match decision {
                PermissionDecision::AllowAlways => json!({
                    "permissions": params.get("permissions").cloned().unwrap_or_else(|| json!({})),
                    "scope": "session"
                }),
                PermissionDecision::AllowOnce => json!({
                    "permissions": params.get("permissions").cloned().unwrap_or_else(|| json!({})),
                    "scope": "turn"
                }),
                PermissionDecision::Deny => json!({ "permissions": {}, "scope": "turn" }),
            };
            send_reply(writer, id, reply).map_err(|err| {
                record_error(ctx.turns, ctx.turn_id, err);
                AcpTurnStatus::Failed
            })
        }
        "execCommandApproval" | "applyPatchApproval" => {
            let tool_name = params
                .get("command")
                .and_then(Value::as_array)
                .map(|parts| {
                    parts
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| method.to_string());
            let decision = request_permission(ctx, id, &tool_name, None)?;
            let wire_decision = match decision {
                PermissionDecision::AllowOnce => "approved",
                PermissionDecision::AllowAlways => "approved_for_session",
                PermissionDecision::Deny => "denied",
            };
            send_reply(writer, id, json!({ "decision": wire_decision }))
                .map_err(|err| {
                    record_error(ctx.turns, ctx.turn_id, err);
                    AcpTurnStatus::Failed
                })
        }
        "item/tool/requestUserInput" => {
            let response = if let Some(auto_reply) = try_auto_approve_user_input(ctx, params) {
                auto_reply
            } else if let Some((form, ids)) = build_user_input_form_request(thread_id, params) {
                let answer = crate::acp_questions::ask(ctx, thread_id, &form);
                if ctx.cancelled.load(Ordering::Acquire) {
                    return Err(AcpTurnStatus::Cancelled);
                }
                convert_form_answer_to_user_input(&answer, &ids)
            } else {
                json!({ "answers": {} })
            };
            send_reply(writer, id, response).map_err(|err| {
                record_error(ctx.turns, ctx.turn_id, err);
                AcpTurnStatus::Failed
            })
        }
        "mcpServer/elicitation/request" => {
            let answer = if is_codex_approval_elicitation(params) {
                let tool_name = codex_elicitation_tool_name(params);
                if let Some(decision) = evaluate_permission(&tool_name, None, ctx.auto_approve) {
                    with_turn(ctx.turns, ctx.turn_id, |rt| {
                        rt.emit(
                            ctx.turn_id,
                            TurnEvent::PolicyDecision {
                                tool_name,
                                decision,
                            },
                        );
                    });
                    match decision {
                        PermissionDecision::AllowOnce | PermissionDecision::AllowAlways => {
                            json!({
                                "action": "accept",
                                "content": {},
                                "_meta": { "persist": "session" }
                            })
                        }
                        PermissionDecision::Deny => json!({ "action": "decline" }),
                    }
                } else {
                    let mut patched = params.clone();
                    if let Some(obj) = patched.as_object_mut() {
                        obj.entry("sessionId".to_string())
                            .or_insert_with(|| Value::String(thread_id.to_string()));
                    }
                    crate::acp_questions::ask(ctx, thread_id, &patched)
                }
            } else {
                let mut patched = params.clone();
                if let Some(obj) = patched.as_object_mut() {
                    obj.entry("sessionId".to_string())
                        .or_insert_with(|| Value::String(thread_id.to_string()));
                }
                crate::acp_questions::ask(ctx, thread_id, &patched)
            };
            if ctx.cancelled.load(Ordering::Acquire) {
                return Err(AcpTurnStatus::Cancelled);
            }
            send_reply(writer, id, answer).map_err(|err| {
                record_error(ctx.turns, ctx.turn_id, err);
                AcpTurnStatus::Failed
            })
        }
        _ => send_error_reply(writer, id, -32601, "Unsupported server request").map_err(|err| {
            record_error(ctx.turns, ctx.turn_id, err);
            AcpTurnStatus::Failed
        }),
    }
}

fn handle_codex_notification(
    ctx: &AcpProtocolContext<'_>,
    thread_id: &str,
    method: &str,
    params: &Value,
    state: &mut CodexTurnState,
) -> Option<AcpTurnStatus> {
    match method {
        "turn/started" => {
            if let Some(tid) = params
                .get("turn")
                .and_then(|t| t.get("id"))
                .and_then(Value::as_str)
            {
                state.register_steering(ctx, thread_id, tid);
            }
        }
        "item/agentMessage/delta" => {
            if let Some(item_id) = params.get("itemId").and_then(Value::as_str) {
                state.streamed_agent_items.insert(item_id.to_string());
            }
            if let Some(delta) = params
                .get("delta")
                .and_then(Value::as_str)
                .filter(|d| !d.is_empty())
            {
                let (visible, thought) = state.think_filter.push(delta);
                with_turn(ctx.turns, ctx.turn_id, |rt| {
                    if !thought.is_empty() {
                        rt.emit(ctx.turn_id, TurnEvent::Thought(thought));
                    }
                    if !visible.is_empty() {
                        rt.emit(ctx.turn_id, TurnEvent::Text(visible));
                    }
                });
            }
        }
        "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
            if let Some(item_id) = params.get("itemId").and_then(Value::as_str) {
                state.streamed_reasoning_items.insert(item_id.to_string());
            }
            if let Some(delta) = params
                .get("delta")
                .and_then(Value::as_str)
                .filter(|d| !d.is_empty())
            {
                with_turn(ctx.turns, ctx.turn_id, |rt| {
                    rt.emit(ctx.turn_id, TurnEvent::Thought(delta.to_string()));
                });
            }
        }
        "item/started" => {
            if let Some(item) = params.get("item") {
                emit_codex_item_event(ctx, item, true, state);
            }
        }
        "item/completed" => {
            if let Some(item) = params.get("item") {
                emit_codex_item_event(ctx, item, false, state);
            }
        }
        "thread/compacted" => {
            if !state.emitted_compaction_item {
                with_turn(ctx.turns, ctx.turn_id, |rt| {
                    rt.emit(
                        ctx.turn_id,
                        TurnEvent::Compaction {
                            status: "completed".into(),
                            summary: None,
                            meta: None,
                        },
                    );
                });
            }
        }
        "thread/tokenUsage/updated" => {
            if let Some(usage) = extract_codex_token_usage(params) {
                with_turn(ctx.turns, ctx.turn_id, |rt| {
                    rt.emit(ctx.turn_id, TurnEvent::Usage(usage.to_string()));
                });
            }
        }
        "error" => {
            let msg = params
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("Codex app-server error")
                .to_string();
            if params
                .get("willRetry")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                with_turn(ctx.turns, ctx.turn_id, |rt| {
                    rt.emit(ctx.turn_id, TurnEvent::Status(msg));
                });
            } else {
                state.pending_error = Some(msg);
            }
        }
        "turn/completed" => {
            state.flush_think(ctx);
            let turn = params.get("turn");
            let status = turn
                .and_then(|t| t.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("completed");
            return Some(match status {
                "interrupted" => AcpTurnStatus::Cancelled,
                "failed" => {
                    let msg = turn
                        .and_then(|t| t.get("error"))
                        .and_then(|e| e.get("message"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| state.pending_error.take())
                        .unwrap_or_else(|| "Codex turn failed".into());
                    record_error(ctx.turns, ctx.turn_id, msg);
                    AcpTurnStatus::Failed
                }
                _ => AcpTurnStatus::Completed,
            });
        }
        _ => {}
    }
    None
}

fn open_codex_session<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    ctx: &AcpProtocolContext<'_>,
) -> Result<CodexSession, String> {
    send_request(writer, 1, "initialize", initialize_params())?;
    let _ = read_reply_for_id(reader, 1)?;
    send_notification(writer, "initialized", json!({}))?;

    let mut params = Map::new();
    params.insert("cwd".into(), Value::String(ctx.cwd.to_string()));
    params.insert("ephemeral".into(), Value::Bool(true));
    params.insert("approvalPolicy".into(), json!("on-request"));
    params.insert("approvalsReviewer".into(), json!("user"));
    params.insert("sandbox".into(), json!("workspace-write"));
    if let Some(model) = effective_model_for(ctx) {
        params.insert("model".into(), Value::String(model));
    }
    if let Some(cfg) = build_codex_mcp_config(ctx.mcp_servers) {
        params.insert("config".into(), cfg);
    }

    send_request(writer, 2, "thread/start", Value::Object(params))?;
    let res = read_reply_for_id(reader, 2)?;
    let thread_id = res
        .get("thread")
        .and_then(|t| t.get("id"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| "Codex thread/start omitted thread.id".to_string())?
        .to_string();

    Ok(CodexSession {
        thread_id,
        next_rpc_id: 3,
    })
}

fn start_codex_turn<W: Write>(
    writer: &mut W,
    ctx: &AcpProtocolContext<'_>,
    session: &mut CodexSession,
) -> Result<u64, String> {
    let req_id = session.next_rpc_id;
    session.next_rpc_id += 1;

    let mut params = Map::new();
    params.insert("threadId".into(), Value::String(session.thread_id.clone()));
    params.insert(
        "input".into(),
        json!([{ "type": "text", "text": ctx.prompt }]),
    );
    params.insert("approvalPolicy".into(), json!("on-request"));
    params.insert("approvalsReviewer".into(), json!("user"));
    if let Some(model) = effective_model_for(ctx) {
        params.insert("model".into(), Value::String(model));
    }
    if let Some(effort) = effective_effort_for(ctx) {
        params.insert("effort".into(), Value::String(effort));
    }
    send_request(writer, req_id, "turn/start", Value::Object(params))?;
    Ok(req_id)
}

struct ActiveSteeringGuard<'a>(&'a AcpProtocolContext<'a>);
impl Drop for ActiveSteeringGuard<'_> {
    fn drop(&mut self) {
        with_turn(self.0.turns, self.0.turn_id, |turn| turn.steering = None);
    }
}

/// Runs one turn on a `codex app-server --stdio` process, reusing an existing warm thread when provided.
pub(crate) fn run_codex_protocol_with_session<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    ctx: &AcpProtocolContext<'_>,
    initial_session: Option<CodexSession>,
) -> (AcpTurnStatus, Option<CodexSession>) {
    if ctx.cancelled.load(Ordering::Acquire) {
        return (AcpTurnStatus::Cancelled, None);
    }
    let _steering = ActiveSteeringGuard(ctx);
    let fail = |error: String| {
        if ctx.cancelled.load(Ordering::Acquire) {
            (AcpTurnStatus::Cancelled, None)
        } else {
            record_error(ctx.turns, ctx.turn_id, error);
            (AcpTurnStatus::Failed, None)
        }
    };

    let mut session = match initial_session {
        Some(existing) => existing,
        None => match open_codex_session(reader, writer, ctx) {
            Ok(s) => s,
            Err(err) => return fail(err),
        },
    };
    let turn_req_id = match start_codex_turn(writer, ctx, &mut session) {
        Ok(id) => id,
        Err(err) => return fail(err),
    };

    let mut state = CodexTurnState::new();
    let mut line = String::new();
    loop {
        if ctx.cancelled.load(Ordering::SeqCst) {
            return (AcpTurnStatus::Cancelled, None);
        }
        line.clear();
        let n = match reader.read_line(&mut line) {
            Ok(n) => n,
            Err(err) => return fail(format!("Codex stdout read error: {err}")),
        };
        if n == 0 {
            state.flush_think(ctx);
            let msg = state
                .pending_error
                .take()
                .unwrap_or_else(|| "Codex closed stdout before completing the turn".into());
            return fail(msg);
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => continue,
        };

        let method = msg.get("method").and_then(Value::as_str);
        let id = msg.get("id").and_then(parse_rpc_id);

        match (method, id) {
            (Some(method), Some(req_id)) => {
                let params = msg.get("params").unwrap_or(&Value::Null);
                if let Err(status) =
                    handle_codex_server_request(writer, ctx, &session.thread_id, &req_id, method, params)
                {
                    return (status, None);
                }
            }
            (Some(method), None) => {
                let params = msg.get("params").unwrap_or(&Value::Null);
                if let Some(done_status) =
                    handle_codex_notification(ctx, &session.thread_id, method, params, &mut state)
                {
                    return if done_status == AcpTurnStatus::Completed {
                        (AcpTurnStatus::Completed, Some(session))
                    } else {
                        (done_status, None)
                    };
                }
            }
            (None, Some(Id::Number(num))) if u64::try_from(num) == Ok(turn_req_id) => {
                if let Some(err) = msg.get("error") {
                    let detail = err
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .unwrap_or_else(|| err.to_string());
                    return fail(format!("Codex turn/start failed: {detail}"));
                }
                if let Some(tid) = msg
                    .get("result")
                    .and_then(|r| r.get("turn"))
                    .and_then(|t| t.get("id"))
                    .and_then(Value::as_str)
                {
                    state.register_steering(ctx, &session.thread_id, tid);
                }
            }
            (None, Some(Id::Text(ref text_id))) => {
                if let Some(message_id) = text_id
                    .strip_prefix("steer-")
                    .and_then(|n| n.parse::<u32>().ok())
                {
                    let injected = msg.get("error").is_none();
                    with_turn(ctx.turns, ctx.turn_id, |rt| {
                        rt.emit(
                            ctx.turn_id,
                            TurnEvent::SteerOutcome {
                                message_id,
                                injected,
                            },
                        );
                    });
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::{AcpEventKind, AcpSelection};
    use crate::acp_process::TurnRuntime;
    use std::collections::HashMap;
    use std::io::Cursor;
    use std::sync::atomic::AtomicBool;

    fn test_runtime(prompt: &str, cancelled: Arc<AtomicBool>) -> TurnRuntime {
        TurnRuntime::new(
            "demo".into(),
            "codex".into(),
            prompt.into(),
            cancelled,
            Arc::new(Mutex::new(None)),
        )
    }

    #[test]
    fn probes_codex_app_server_models_including_gpt6_family_and_efforts() {
        let stdout = concat!(
            r#"{"id":1,"result":{"userAgent":"lane/0.177.1"}}"#, "\n",
            r#"{"method":"configWarning","params":{"summary":"deprecated"}}"#, "\n",
            r#"{"id":2,"result":{"data":[{"id":"gpt-6.2-sol","model":"gpt-6.2-sol","displayName":"GPT-6.2-Sol","hidden":false,"isDefault":true,"defaultReasoningEffort":"low","supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"medium"},{"reasoningEffort":"high"},{"reasoningEffort":"xhigh"},{"reasoningEffort":"max"},{"reasoningEffort":"ultra"}]},{"id":"gpt-6.2-astra","model":"gpt-6.2-astra","displayName":"GPT-6.2-Astra","hidden":false,"isDefault":false,"supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"high"}]},{"id":"gpt-reserve","model":"gpt-reserve","displayName":"Reserve","hidden":true}],"nextCursor":"p2"}}"#, "\n",
            r#"{"id":3,"result":{"data":[{"id":"gpt-6.1-terra","model":"gpt-6.1-terra","displayName":"GPT-6.1 Terra","hidden":false,"isDefault":false}],"nextCursor":null}}"#, "\n",
        );
        let mut reader = Cursor::new(stdout.as_bytes());
        let mut written = Vec::new();
        let selects = probe_codex_stream(&mut reader, &mut written).unwrap();
        assert_eq!(selects.len(), 2);
        assert_eq!(selects[0].id, "model");
        assert_eq!(selects[0].current, "gpt-6.2-sol");
        let values: Vec<&str> = selects[0].options.iter().map(|o| o.value.as_str()).collect();
        assert_eq!(values, ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra"]);
        assert_eq!(selects[1].category, "thought_level");
        assert_eq!(selects[1].current, "low");
        let efforts: Vec<(&str, &str)> = selects[1]
            .options
            .iter()
            .map(|o| (o.value.as_str(), o.name.as_str()))
            .collect();
        assert_eq!(
            efforts,
            [
                ("low", "Low"),
                ("medium", "Medium"),
                ("high", "High"),
                ("xhigh", "Extra"),
                ("max", "Max"),
                ("ultra", "Ultra"),
            ]
        );
    }

    #[test]
    fn runs_codex_turn_with_streaming_tools_permissions_usage_and_warm_reuse() {
        let cancelled = Arc::new(AtomicBool::new(false));
        let turns = Arc::new(Mutex::new(HashMap::from([(
            "turn-codex-1".to_string(),
            test_runtime("Update hero", Arc::clone(&cancelled)),
        )])));
        let stdout = concat!(
            r#"{"id":1,"result":{"userAgent":"lane/0.177.1"}}"#, "\n",
            r#"{"id":2,"result":{"thread":{"id":"thr-1"}}}"#, "\n",
            r#"{"id":3,"result":{"turn":{"id":"ct-1","status":"inProgress","items":[]}}}"#, "\n",
            r#"{"method":"item/reasoning/summaryTextDelta","params":{"threadId":"thr-1","turnId":"ct-1","itemId":"r-1","delta":"Checking layout"}}"#, "\n",
            r#"{"method":"item/commandExecution/requestApproval","id":90,"params":{"threadId":"thr-1","turnId":"ct-1","itemId":"c-1","command":"ls pages"}}"#, "\n",
            r#"{"method":"item/started","params":{"threadId":"thr-1","turnId":"ct-1","item":{"type":"fileChange","id":"f-1","status":"inProgress","changes":[{"path":"/work/pages/home.html","kind":"update","diff":""}]}}}"#, "\n",
            r#"{"method":"item/completed","params":{"threadId":"thr-1","turnId":"ct-1","item":{"type":"fileChange","id":"f-1","status":"completed","changes":[{"path":"/work/pages/home.html","kind":"update","diff":""}]}}}"#, "\n",
            r#"{"method":"item/agentMessage/delta","params":{"threadId":"thr-1","turnId":"ct-1","itemId":"m-1","delta":"Updated hero."}}"#, "\n",
            r#"{"method":"item/completed","params":{"threadId":"thr-1","turnId":"ct-1","item":{"type":"agentMessage","id":"m-1","text":"Updated hero."}}}"#, "\n",
            r#"{"method":"thread/tokenUsage/updated","params":{"threadId":"thr-1","turnId":"ct-1","tokenUsage":{"total":{"inputTokens":1200,"cachedInputTokens":800,"outputTokens":250,"reasoningOutputTokens":50,"totalTokens":1450},"last":{"inputTokens":1200,"cachedInputTokens":800,"outputTokens":250,"reasoningOutputTokens":50,"totalTokens":1450},"modelContextWindow":400000}}}"#, "\n",
            r#"{"method":"turn/completed","params":{"threadId":"thr-1","turn":{"id":"ct-1","status":"completed","items":[]}}}"#, "\n",
        );
        let mcp_servers = json!([
            { "type": "http", "name": "lane", "url": "http://127.0.0.1:43210/mcp?project=demo", "headers": [] }
        ]);
        let selection = AcpSelection {
            model: Some("gpt-6.2-sol".into()),
            effort: Some("ultra".into()),
        };
        let ctx = AcpProtocolContext {
            turns: &turns,
            turn_id: "turn-codex-1",
            mcp_servers: &mcp_servers,
            configured_model: None,
            allow_unadvertised_model: true,
            model_prefix: Some("codex-business/"),
            cwd: "/work",
            prompt: "Update hero",
            selection: &selection,
            interactive: true,
            steering_stdin: None,
            auto_approve: true,
            cancelled: &cancelled,
        };
        let mut reader = Cursor::new(stdout.as_bytes());
        let mut written = Vec::new();
        let (status, sess) = run_codex_protocol_with_session(&mut reader, &mut written, &ctx, None);
        assert_eq!(status, AcpTurnStatus::Completed);
        let sess = sess.expect("warm codex session should be returned");
        assert_eq!(sess.thread_id, "thr-1");

        let sent: Vec<Value> = String::from_utf8(written)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(sent[2]["method"], "thread/start");
        assert_eq!(sent[2]["params"]["model"], "codex-business/gpt-6.2-sol");
        assert_eq!(
            sent[2]["params"]["config"]["mcp_servers.lane.url"],
            "http://127.0.0.1:43210/mcp?project=demo"
        );
        assert_eq!(sent[3]["method"], "turn/start");
        assert_eq!(sent[3]["params"]["effort"], "ultra");
        assert_eq!(sent[4]["id"], 90);
        assert_eq!(sent[4]["result"]["decision"], "accept");

        let guard = turns.lock().unwrap();
        let events = &guard["turn-codex-1"].events;
        let text: String = events
            .iter()
            .filter(|e| e.kind == AcpEventKind::Text)
            .map(|e| e.message.as_str())
            .collect();
        assert_eq!(text, "Updated hero.");
        assert!(events
            .iter()
            .any(|e| e.tool_name.as_deref() == Some("thought") && e.message.contains("Checking layout")));
        assert!(events
            .iter()
            .any(|e| e.tool_name.as_deref() == Some("change") && e.message.contains("pages/home.html")));
        assert!(events
            .iter()
            .any(|e| e.tool_name.as_deref() == Some("usage") && e.message.contains("\"contextSize\":400000")));
    }

    #[test]
    fn denies_protected_home_scan_in_codex_command_approval() {
        let cancelled = Arc::new(AtomicBool::new(false));
        let turns = Arc::new(Mutex::new(HashMap::from([(
            "turn-codex-deny".to_string(),
            test_runtime("Inspect", Arc::clone(&cancelled)),
        )])));
        let stdout = concat!(
            r#"{"id":3,"result":{"turn":{"id":"ct-2","status":"inProgress","items":[]}}}"#, "\n",
            r#"{"method":"item/commandExecution/requestApproval","id":7,"params":{"threadId":"thr-1","turnId":"ct-2","itemId":"c-1","command":"find ~ -name '*.png'"}}"#, "\n",
            r#"{"method":"turn/completed","params":{"threadId":"thr-1","turn":{"id":"ct-2","status":"completed","items":[]}}}"#, "\n",
        );
        let empty = json!([]);
        let selection = AcpSelection::default();
        let ctx = AcpProtocolContext {
            turns: &turns,
            turn_id: "turn-codex-deny",
            mcp_servers: &empty,
            configured_model: None,
            allow_unadvertised_model: true,
            model_prefix: None,
            cwd: "/work",
            prompt: "Inspect",
            selection: &selection,
            interactive: false,
            steering_stdin: None,
            auto_approve: true,
            cancelled: &cancelled,
        };
        let mut reader = Cursor::new(stdout.as_bytes());
        let mut written = Vec::new();
        let (status, _) = run_codex_protocol_with_session(
            &mut reader,
            &mut written,
            &ctx,
            Some(CodexSession {
                thread_id: "thr-1".into(),
                next_rpc_id: 3,
            }),
        );
        assert_eq!(status, AcpTurnStatus::Completed);
        let sent: Vec<Value> = String::from_utf8(written)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(sent[1]["id"], 7);
        assert_eq!(sent[1]["result"]["decision"], "decline");
    }

    #[test]
    fn auto_approves_codex_mcp_elicitation_and_tool_approval_user_input_when_auto_approve_is_on() {
        let cancelled = Arc::new(AtomicBool::new(false));
        let turns = Arc::new(Mutex::new(HashMap::from([(
            "turn-codex-mcp-auto".to_string(),
            test_runtime("Build", Arc::clone(&cancelled)),
        )])));
        let stdout = concat!(
            r#"{"id":3,"result":{"turn":{"id":"ct-3","status":"inProgress","items":[]}}}"#, "\n",
            r#"{"method":"mcpServer/elicitation/request","id":11,"params":{"threadId":"thr-1","serverName":"lane","mode":"form","message":"Allow lane to run apply_changes?","requestedSchema":{"type":"object","properties":{}},"_meta":{"codex_approval_kind":"mcp_tool_call","tool_name":"apply_changes"}}}"#, "\n",
            r#"{"method":"item/tool/requestUserInput","id":12,"params":{"threadId":"thr-1","questions":[{"id":"mcp_tool_call_approval_1","header":"lane","question":"Allow apply_changes?","options":[{"label":"Approve Once"},{"label":"Approve this session"},{"label":"Cancel"}]}]}}"#, "\n",
            r#"{"method":"turn/completed","params":{"threadId":"thr-1","turn":{"id":"ct-3","status":"completed","items":[]}}}"#, "\n",
        );
        let empty = json!([]);
        let selection = AcpSelection::default();
        let ctx = AcpProtocolContext {
            turns: &turns,
            turn_id: "turn-codex-mcp-auto",
            mcp_servers: &empty,
            configured_model: None,
            allow_unadvertised_model: true,
            model_prefix: None,
            cwd: "/work",
            prompt: "Build",
            selection: &selection,
            interactive: true,
            steering_stdin: None,
            auto_approve: true,
            cancelled: &cancelled,
        };
        let mut reader = Cursor::new(stdout.as_bytes());
        let mut written = Vec::new();
        let (status, _) = run_codex_protocol_with_session(
            &mut reader,
            &mut written,
            &ctx,
            Some(CodexSession {
                thread_id: "thr-1".into(),
                next_rpc_id: 3,
            }),
        );
        assert_eq!(status, AcpTurnStatus::Completed);
        let sent: Vec<Value> = String::from_utf8(written)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(sent[1]["id"], 11);
        assert_eq!(sent[1]["result"]["action"], "accept");
        assert_eq!(sent[1]["result"]["_meta"]["persist"], "session");
        assert_eq!(sent[2]["id"], 12);
        assert_eq!(
            sent[2]["result"]["answers"]["mcp_tool_call_approval_1"]["answers"],
            json!(["Approve this session"])
        );
        let rt = turns.lock().unwrap();
        let events = &rt["turn-codex-mcp-auto"].events;
        assert!(
            !events.iter().any(|ev| ev.kind == crate::acp::AcpEventKind::Question),
            "auto-approved MCP requests must not emit interactive questions"
        );
    }
}
