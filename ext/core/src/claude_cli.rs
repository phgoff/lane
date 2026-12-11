//! Native Claude Code CLI (`claude --output-format stream-json --input-format stream-json`) driver.
use crate::acp::{
    extract_cost, first_num, handle_tool_update, parse_token_record_json,
    relativize_for_permission, AcpConfigChoice, AcpConfigSelect, AcpProtocolContext, AcpTurnStatus,
    PermissionDecision, ThinkStreamFilter, TurnEvent, TurnUpdateState,
};
use crate::acp_catalog::gateway_model_name;
use crate::acp_process::{
    record_error, request_permission, with_turn, SpawnHarnessOptions, SteeringChannel,
    SteeringProtocol,
};
use crate::acp_wire::{Id, ToolUpdate};
use crate::paths::CustomAcpHarness;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, Write};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug)]
pub(crate) struct ClaudeSession {
    pub(crate) session_id: String,
    pub(crate) current_model: Option<String>,
    pub(crate) current_effort: Option<String>,
    pub(crate) next_req_id: u64,
}

impl ClaudeSession {
    pub(crate) fn matches_effort(&self, requested: Option<&str>) -> bool {
        let norm = |v: Option<&str>| {
            v.map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
                .map(str::to_ascii_lowercase)
        };
        norm(self.current_effort.as_deref()) == norm(requested)
    }
}

fn write_json_line(writer: &mut impl Write, payload: &Value) -> Result<(), String> {
    let mut bytes =
        serde_json::to_vec(payload).map_err(|e| format!("Encode Claude stream frame: {e}"))?;
    bytes.push(b'\n');
    writer
        .write_all(&bytes)
        .and_then(|_| writer.flush())
        .map_err(|e| format!("Write Claude stdin: {e}"))
}

fn has_flag(args: &[String], flag: &str) -> bool {
    let eq = format!("{flag}=");
    args.iter().any(|a| a == flag || a.starts_with(&eq))
}

pub(crate) fn effective_claude_model(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|m| !m.is_empty() && !m.eq_ignore_ascii_case("default") && *m != "claude/default")
        .map(|m| m.strip_prefix("claude/").unwrap_or(m).to_string())
}

pub(crate) fn effective_claude_effort(
    effort: Option<&str>,
    settings_default: Option<&str>,
) -> Option<String> {
    [effort, settings_default]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|e| !e.is_empty() && !e.eq_ignore_ascii_case("default"))
        .map(str::to_ascii_lowercase)
}

/// Converts Lane's ACP MCP server list into Claude Code's `{"mcpServers": {...}}` config object.
pub(crate) fn build_claude_mcp_config(mcp_servers: &Value) -> Option<Value> {
    let servers = mcp_servers.as_array()?;
    let mut map = Map::new();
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
            let mut entry = Map::new();
            entry.insert("type".into(), json!("http"));
            entry.insert("url".into(), Value::String(url.into()));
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
                    entry.insert("headers".into(), Value::Object(hdr_map));
                }
            }
            map.insert(name.to_string(), Value::Object(entry));
        } else if let Some(command) = server
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|c| !c.is_empty())
        {
            let mut entry = Map::new();
            entry.insert("type".into(), json!("stdio"));
            entry.insert("command".into(), Value::String(command.into()));
            if let Some(args) = server.get("args").and_then(Value::as_array) {
                if !args.is_empty() {
                    entry.insert("args".into(), Value::Array(args.clone()));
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
                    entry.insert("env".into(), Value::Object(env_map));
                }
            }
            map.insert(name.to_string(), Value::Object(entry));
        }
    }
    (!map.is_empty()).then(|| json!({ "mcpServers": map }))
}

pub(crate) fn claude_runtime_args(
    harness: &CustomAcpHarness,
    options: &SpawnHarnessOptions<'_>,
    mcp_config_path: Option<&str>,
) -> Vec<String> {
    let mut args = harness.args.clone();
    if !has_flag(&args, "--print") && !args.iter().any(|a| a == "-p") {
        args.push("--print".into());
    }
    if !has_flag(&args, "--verbose") {
        args.push("--verbose".into());
    }
    if !has_flag(&args, "--output-format") {
        args.push("--output-format".into());
        args.push("stream-json".into());
    }
    if !has_flag(&args, "--input-format") {
        args.push("--input-format".into());
        args.push("stream-json".into());
    }
    if !has_flag(&args, "--permission-prompt-tool") {
        args.push("--permission-prompt-tool".into());
        args.push("stdio".into());
    }
    if !has_flag(&args, "--no-session-persistence")
        && !has_flag(&args, "--resume")
        && !args.iter().any(|a| a == "-r" || a == "-c")
        && !has_flag(&args, "--continue")
    {
        args.push("--no-session-persistence".into());
    }

    if options.probe_only {
        if !has_flag(&args, "--strict-mcp-config") {
            args.push("--strict-mcp-config".into());
        }
        if !has_flag(&args, "--mcp-config") {
            args.push("--mcp-config".into());
            args.push(r#"{"mcpServers":{}}"#.into());
        }
        return args;
    }

    if !has_flag(&args, "--include-partial-messages") {
        args.push("--include-partial-messages".into());
    }
    if !has_flag(&args, "--model") {
        if let Some(model) = effective_claude_model(options.selected_model) {
            args.push("--model".into());
            args.push(model);
        }
    }
    if !has_flag(&args, "--effort") {
        if let Some(effort) = effective_claude_effort(options.effort, options.settings_default_effort)
        {
            args.push("--effort".into());
            args.push(effort);
        }
    }
    if !has_flag(&args, "--mcp-config") {
        if let Some(path) = mcp_config_path {
            args.push("--mcp-config".into());
            args.push(path.to_string());
        }
    }
    args
}

fn format_claude_effort_label(effort: &str) -> String {
    match effort.trim().to_ascii_lowercase().as_str() {
        "low" => "Low".into(),
        "medium" => "Medium".into(),
        "high" => "High".into(),
        "xhigh" => "Extra".into(),
        "max" => "Max".into(),
        other => {
            let mut chars = other.chars();
            chars.next().map_or_else(String::new, |first| {
                format!("{}{}", first.to_ascii_uppercase(), chars.as_str())
            })
        }
    }
}

fn format_claude_model_label(value: &str, display_name: Option<&str>, resolved: Option<&str>) -> String {
    let display = display_name.map(str::trim).filter(|s| !s.is_empty());
    if value.eq_ignore_ascii_case("default") {
        return display.unwrap_or("Default (recommended)").to_string();
    }
    if let Some(name) = display {
        if name.chars().any(|c| c.is_ascii_digit()) {
            return name.to_string();
        }
    }
    if let Some(resolved_id) = resolved.map(str::trim).filter(|s| !s.is_empty()) {
        return gateway_model_name(resolved_id);
    }
    display.unwrap_or(value).to_string()
}

fn selects_from_claude_init(response: &Value) -> Vec<AcpConfigSelect> {
    let Some(raw_models) = response.get("models").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut models = Vec::new();
    let mut seen_models = HashSet::new();
    let mut efforts = Vec::new();
    let mut seen_efforts = HashSet::new();

    for entry in raw_models {
        let resolved = entry.get("resolvedModel").and_then(Value::as_str);
        let Some(value) = entry
            .get("value")
            .and_then(Value::as_str)
            .or(resolved)
            .map(str::trim)
            .filter(|v| !v.is_empty())
        else {
            continue;
        };
        if !seen_models.insert(value.to_ascii_lowercase()) {
            continue;
        }
        let display = entry.get("displayName").and_then(Value::as_str);
        models.push(AcpConfigChoice {
            value: value.to_string(),
            name: format_claude_model_label(value, display, resolved),
        });
        if let Some(levels) = entry.get("supportedEffortLevels").and_then(Value::as_array) {
            for level in levels {
                if let Some(raw) = level.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if seen_efforts.insert(raw.to_ascii_lowercase()) {
                        efforts.push(AcpConfigChoice {
                            value: raw.to_string(),
                            name: format_claude_effort_label(raw),
                        });
                    }
                }
            }
        }
    }

    if models.is_empty() {
        return Vec::new();
    }

    let current_model = models
        .iter()
        .find(|m| m.value.eq_ignore_ascii_case("default"))
        .unwrap_or(&models[0])
        .value
        .clone();

    let mut selects = vec![AcpConfigSelect {
        id: "model".into(),
        name: "Model".into(),
        category: "model".into(),
        current: current_model,
        options: models,
    }];

    if !efforts.is_empty() {
        let current_effort = efforts
            .iter()
            .find(|e| e.value.eq_ignore_ascii_case("medium"))
            .or_else(|| efforts.first())
            .map(|e| e.value.clone())
            .unwrap_or_default();
        selects.push(AcpConfigSelect {
            id: "effort".into(),
            name: "Reasoning Effort".into(),
            category: "thought_level".into(),
            current: current_effort,
            options: efforts,
        });
    }
    selects
}

fn read_control_response<R: BufRead>(
    reader: &mut R,
    expected_req_id: &str,
    captured_session_id: &mut Option<String>,
) -> Result<Value, String> {
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("Claude stream read failed: {e}"))?;
        if n == 0 {
            return Err(format!(
                "Claude CLI closed stdout before control response {expected_req_id}"
            ));
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if captured_session_id.is_none() {
            if let Some(sid) = msg
                .get("session_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                *captured_session_id = Some(sid.to_string());
            }
        }
        if msg.get("type").and_then(Value::as_str) != Some("control_response") {
            continue;
        }
        let Some(resp) = msg.get("response") else {
            continue;
        };
        if resp.get("request_id").and_then(Value::as_str) != Some(expected_req_id) {
            continue;
        }
        if resp.get("subtype").and_then(Value::as_str) == Some("error") {
            let err = resp
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Claude control request failed");
            return Err(err.to_string());
        }
        return Ok(resp.get("response").cloned().unwrap_or(Value::Null));
    }
}

/// Probes a `claude` CLI stream-json process via `control_request` `initialize`.
pub(crate) fn probe_claude_stream<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
) -> Result<Vec<AcpConfigSelect>, String> {
    write_json_line(
        writer,
        &json!({
            "type": "control_request",
            "request_id": "lane-init-1",
            "request": { "subtype": "initialize" }
        }),
    )?;
    let mut session_id = None;
    let init_resp = read_control_response(reader, "lane-init-1", &mut session_id)?;
    Ok(selects_from_claude_init(&init_resp))
}

fn send_control_success(writer: &mut impl Write, request_id: &str, response: Value) -> Result<(), String> {
    write_json_line(
        writer,
        &json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": request_id,
                "response": response
            }
        }),
    )
}

fn send_control_error(writer: &mut impl Write, request_id: &str, error: &str) -> Result<(), String> {
    write_json_line(
        writer,
        &json!({
            "type": "control_response",
            "response": {
                "subtype": "error",
                "request_id": request_id,
                "error": error
            }
        }),
    )
}

fn infer_claude_tool_kind(tool_name: &str) -> &'static str {
    let lower = tool_name.trim().to_ascii_lowercase();
    match lower.as_str() {
        "write" | "edit" | "multiedit" | "notebookedit" => "edit",
        "bash" | "shell" => "execute",
        "read" | "glob" | "grep" | "ls" => "read",
        "websearch" | "webfetch" => "search",
        _ => "tool",
    }
}

fn is_write_tool(tool_name: &str) -> bool {
    matches!(
        tool_name.trim().to_ascii_lowercase().as_str(),
        "write" | "edit" | "multiedit" | "notebookedit"
    )
}

fn extract_claude_result_usage(msg: &Value) -> Option<Value> {
    let mut merged = parse_token_record_json(msg.get("usage")).unwrap_or_default();
    if let Some(cost) = msg.as_object().and_then(extract_cost) {
        merged.insert("cost".into(), cost);
    }
    if let Some(model_usage) = msg.get("modelUsage").and_then(Value::as_object) {
        let mut max_window: Option<f64> = None;
        for entry in model_usage.values() {
            if let Some(obj) = entry.as_object() {
                if let Some(w) = first_num(obj, &["contextWindow", "context_window"], true) {
                    max_window = Some(max_window.map_or(w, |prev| prev.max(w)));
                }
            }
        }
        if let Some(w) = max_window {
            merged.insert("contextSize".into(), json!(w));
        }
    }
    (!merged.is_empty()).then_some(Value::Object(merged))
}

fn build_ask_user_question_form(session_id: &str, input: &Value) -> Option<(Value, Vec<(String, String)>)> {
    let questions = input.get("questions")?.as_array()?;
    if questions.is_empty() {
        return None;
    }
    let mut properties = Map::new();
    let mut required = Vec::new();
    let mut keys = Vec::new();
    let mut title = String::new();

    for (idx, q) in questions.iter().enumerate() {
        let Some(prompt) = q
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let field_name = format!("q{idx}");
        let header = q.get("header").and_then(Value::as_str).unwrap_or(prompt);
        let multi = q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false);
        if title.is_empty() {
            title = prompt.to_string();
        }
        let mut prop = Map::new();
        prop.insert("title".into(), json!(header));
        prop.insert("description".into(), json!(prompt));
        let choices: Vec<Value> = q
            .get("options")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|opt| {
                let label = opt.get("label")?.as_str()?;
                let mut obj = Map::new();
                obj.insert("const".into(), json!(label));
                obj.insert("title".into(), json!(label));
                if let Some(d) = opt.get("description").and_then(Value::as_str).filter(|d| !d.is_empty()) {
                    obj.insert("description".into(), json!(d));
                }
                Some(Value::Object(obj))
            })
            .collect();
        if multi && !choices.is_empty() {
            prop.insert("type".into(), json!("array"));
            prop.insert("items".into(), json!({ "anyOf": choices }));
        } else if !choices.is_empty() {
            prop.insert("type".into(), json!("string"));
            prop.insert("oneOf".into(), Value::Array(choices));
        } else {
            prop.insert("type".into(), json!("string"));
        }
        properties.insert(field_name.clone(), Value::Object(prop));
        required.push(json!(field_name));
        keys.push((field_name, prompt.to_string()));
    }

    if keys.is_empty() {
        return None;
    }
    let form = json!({
        "sessionId": session_id,
        "mode": "form",
        "message": title,
        "requestedSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
        }
    });
    Some((form, keys))
}

fn apply_ask_user_answers(input: &Value, answer: &Value, keys: &[(String, String)]) -> Value {
    let mut updated = input.as_object().cloned().unwrap_or_default();
    let mut answers = Map::new();
    if let Some(content) = answer.get("content").and_then(Value::as_object) {
        for (field_name, question_text) in keys {
            if let Some(val) = content.get(field_name) {
                let formatted = match val {
                    Value::String(s) => s.clone(),
                    Value::Array(arr) => arr
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(", "),
                    other => other.to_string(),
                };
                answers.insert(question_text.clone(), Value::String(formatted));
            }
        }
    }
    updated.insert("answers".into(), Value::Object(answers));
    Value::Object(updated)
}

fn handle_claude_control_request<W: Write>(
    writer: &mut W,
    ctx: &AcpProtocolContext<'_>,
    session_id: &str,
    msg: &Value,
) -> Result<(), AcpTurnStatus> {
    let Some(request_id) = msg.get("request_id").and_then(Value::as_str) else {
        return Ok(());
    };
    let request = msg.get("request").unwrap_or(&Value::Null);
    let subtype = request.get("subtype").and_then(Value::as_str).unwrap_or("");

    match subtype {
        "can_use_tool" => {
            let tool_name = request
                .get("tool_name")
                .and_then(Value::as_str)
                .unwrap_or("unknown_tool");
            let input = request
                .get("input")
                .cloned()
                .unwrap_or_else(|| json!({}));

            if tool_name == "AskUserQuestion" {
                let reply = if let Some((form, keys)) = build_ask_user_question_form(session_id, &input)
                {
                    let answer = crate::acp_questions::ask(ctx, session_id, &form);
                    if ctx.cancelled.load(Ordering::Acquire) {
                        return Err(AcpTurnStatus::Cancelled);
                    }
                    if answer.get("action").and_then(Value::as_str) == Some("accept") {
                        json!({
                            "behavior": "allow",
                            "updatedInput": apply_ask_user_answers(&input, &answer, &keys)
                        })
                    } else {
                        json!({ "behavior": "deny", "message": "User declined question" })
                    }
                } else {
                    json!({ "behavior": "deny", "message": "Question could not be displayed" })
                };
                return send_control_success(writer, request_id, reply).map_err(|err| {
                    record_error(ctx.turns, ctx.turn_id, err);
                    AcpTurnStatus::Failed
                });
            }

            let eval_name = if tool_name.eq_ignore_ascii_case("Bash") {
                input
                    .get("command")
                    .and_then(Value::as_str)
                    .filter(|c| !c.trim().is_empty())
                    .unwrap_or(tool_name)
            } else {
                tool_name
            };
            let raw_path = request
                .get("blocked_path")
                .and_then(Value::as_str)
                .or_else(|| {
                    is_write_tool(tool_name).then(|| {
                        input
                            .get("file_path")
                            .or_else(|| input.get("path"))
                            .and_then(Value::as_str)
                    })?
                });
            let target_rel = raw_path
                .map(|p| relativize_for_permission(p, ctx.cwd))
                .filter(|p| !p.is_empty());

            let decision =
                request_permission(ctx, &Id::Text(request_id.to_string()), eval_name, target_rel.as_deref())?;
            let reply = match decision {
                PermissionDecision::AllowOnce | PermissionDecision::AllowAlways => {
                    json!({ "behavior": "allow", "updatedInput": input })
                }
                PermissionDecision::Deny => {
                    json!({ "behavior": "deny", "message": "Denied by user or policy" })
                }
            };
            send_control_success(writer, request_id, reply).map_err(|err| {
                record_error(ctx.turns, ctx.turn_id, err);
                AcpTurnStatus::Failed
            })
        }
        "elicitation" => {
            let mut form = request.clone();
            if let Some(obj) = form.as_object_mut() {
                obj.insert("sessionId".into(), Value::String(session_id.to_string()));
                if let Some(schema) = obj.remove("requested_schema") {
                    obj.insert("requestedSchema".into(), schema);
                }
            }
            let answer = crate::acp_questions::ask(ctx, session_id, &form);
            if ctx.cancelled.load(Ordering::Acquire) {
                return Err(AcpTurnStatus::Cancelled);
            }
            send_control_success(writer, request_id, answer).map_err(|err| {
                record_error(ctx.turns, ctx.turn_id, err);
                AcpTurnStatus::Failed
            })
        }
        _ => send_control_error(writer, request_id, "Unsupported control request").map_err(|err| {
            record_error(ctx.turns, ctx.turn_id, err);
            AcpTurnStatus::Failed
        }),
    }
}

struct ClaudeTurnState {
    think_filter: ThinkStreamFilter,
    update_state: TurnUpdateState,
    tool_names: HashMap<String, String>,
    tool_inputs: HashMap<String, Value>,
    streamed_text: bool,
    streamed_thinking: bool,
    emitted_any_text: bool,
}

impl ClaudeTurnState {
    fn new() -> Self {
        Self {
            think_filter: ThinkStreamFilter::default(),
            update_state: TurnUpdateState::default(),
            tool_names: HashMap::new(),
            tool_inputs: HashMap::new(),
            streamed_text: false,
            streamed_thinking: false,
            emitted_any_text: false,
        }
    }

    fn emit_text(&mut self, ctx: &AcpProtocolContext<'_>, text: &str) {
        if text.is_empty() {
            return;
        }
        let (visible, thought) = self.think_filter.push(text);
        if !visible.is_empty() {
            self.emitted_any_text = true;
        }
        with_turn(ctx.turns, ctx.turn_id, |rt| {
            if !thought.is_empty() {
                rt.emit(ctx.turn_id, TurnEvent::Thought(thought));
            }
            if !visible.is_empty() {
                rt.emit(ctx.turn_id, TurnEvent::Text(visible));
            }
        });
    }

    fn flush_think(&mut self, ctx: &AcpProtocolContext<'_>) {
        let (visible, thought) = self.think_filter.flush();
        if !visible.is_empty() {
            self.emitted_any_text = true;
        }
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
}

fn handle_claude_stream_event(
    ctx: &AcpProtocolContext<'_>,
    event: &Value,
    state: &mut ClaudeTurnState,
) {
    let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "message_start" => {
            state.streamed_text = false;
            state.streamed_thinking = false;
            if let Some(usage) =
                parse_token_record_json(event.get("message").and_then(|m| m.get("usage")))
            {
                with_turn(ctx.turns, ctx.turn_id, |rt| {
                    rt.emit(ctx.turn_id, TurnEvent::Usage(Value::Object(usage).to_string()));
                });
            }
        }
        "content_block_start" => {
            let Some(block) = event.get("content_block") else {
                return;
            };
            if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                let id = block.get("id").and_then(Value::as_str).map(str::to_string);
                let name = block
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_string();
                if let Some(ref tid) = id {
                    state.tool_names.insert(tid.clone(), name.clone());
                }
                let update = ToolUpdate {
                    tool_call_id: id,
                    name: Some(name.clone()),
                    kind: Some(infer_claude_tool_kind(&name).into()),
                    status: Some("in_progress".into()),
                    title: Some(name),
                    path: None,
                    locations: Vec::new(),
                    raw_input: None,
                    content: None,
                    raw_output: None,
                };
                with_turn(ctx.turns, ctx.turn_id, |rt| {
                    handle_tool_update(rt, ctx.turn_id, ctx.cwd, &update, true, &mut state.update_state);
                });
            }
        }
        "content_block_delta" => {
            let Some(delta) = event.get("delta") else {
                return;
            };
            match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                "text_delta" => {
                    if let Some(text) = delta.get("text").and_then(Value::as_str) {
                        state.streamed_text = true;
                        state.emit_text(ctx, text);
                    }
                }
                "thinking_delta" => {
                    if let Some(thinking) = delta
                        .get("thinking")
                        .and_then(Value::as_str)
                        .filter(|t| !t.is_empty())
                    {
                        state.streamed_thinking = true;
                        with_turn(ctx.turns, ctx.turn_id, |rt| {
                            rt.emit(ctx.turn_id, TurnEvent::Thought(thinking.to_string()));
                        });
                    }
                }
                _ => {}
            }
        }
        "message_delta" => {
            if let Some(usage) = parse_token_record_json(event.get("usage")) {
                with_turn(ctx.turns, ctx.turn_id, |rt| {
                    rt.emit(ctx.turn_id, TurnEvent::Usage(Value::Object(usage).to_string()));
                });
            }
        }
        _ => {}
    }
}

fn handle_claude_assistant_message(
    ctx: &AcpProtocolContext<'_>,
    msg: &Value,
    state: &mut ClaudeTurnState,
) {
    let Some(message) = msg.get("message") else {
        return;
    };
    if let Some(blocks) = message.get("content").and_then(Value::as_array) {
        for block in blocks {
            match block.get("type").and_then(Value::as_str).unwrap_or("") {
                "text" if !state.streamed_text => {
                    if let Some(text) = block.get("text").and_then(Value::as_str) {
                        state.emit_text(ctx, text);
                    }
                }
                "thinking" if !state.streamed_thinking => {
                    if let Some(thinking) = block
                        .get("thinking")
                        .and_then(Value::as_str)
                        .filter(|t| !t.is_empty())
                    {
                        with_turn(ctx.turns, ctx.turn_id, |rt| {
                            rt.emit(ctx.turn_id, TurnEvent::Thought(thinking.to_string()));
                        });
                    }
                }
                "tool_use" => {
                    let id = block.get("id").and_then(Value::as_str).map(str::to_string);
                    let name = block
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string();
                    let input = block.get("input").cloned();
                    if let Some(ref tid) = id {
                        state.tool_names.insert(tid.clone(), name.clone());
                        if let Some(ref inp) = input {
                            state.tool_inputs.insert(tid.clone(), inp.clone());
                        }
                    }
                    let update = ToolUpdate {
                        tool_call_id: id,
                        name: Some(name.clone()),
                        kind: Some(infer_claude_tool_kind(&name).into()),
                        status: Some("in_progress".into()),
                        title: Some(name),
                        path: None,
                        locations: Vec::new(),
                        raw_input: input,
                        content: None,
                        raw_output: None,
                    };
                    with_turn(ctx.turns, ctx.turn_id, |rt| {
                        handle_tool_update(
                            rt,
                            ctx.turn_id,
                            ctx.cwd,
                            &update,
                            true,
                            &mut state.update_state,
                        );
                    });
                }
                _ => {}
            }
        }
    }
    if let Some(usage) = parse_token_record_json(message.get("usage")) {
        with_turn(ctx.turns, ctx.turn_id, |rt| {
            rt.emit(ctx.turn_id, TurnEvent::Usage(Value::Object(usage).to_string()));
        });
    }
    state.streamed_text = false;
    state.streamed_thinking = false;
}

fn handle_claude_user_tool_results(
    ctx: &AcpProtocolContext<'_>,
    msg: &Value,
    state: &mut ClaudeTurnState,
) {
    let Some(blocks) = msg
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
    else {
        return;
    };
    for block in blocks {
        if block.get("type").and_then(Value::as_str) != Some("tool_result") {
            continue;
        }
        let tool_id = block
            .get("tool_use_id")
            .and_then(Value::as_str)
            .map(str::to_string);
        let tool_name = tool_id
            .as_deref()
            .and_then(|tid| state.tool_names.get(tid).cloned())
            .unwrap_or_else(|| "tool".into());
        let raw_input = tool_id
            .as_deref()
            .and_then(|tid| state.tool_inputs.get(tid).cloned());
        let is_error = block.get("is_error").and_then(Value::as_bool).unwrap_or(false);
        let raw_content = block.get("content");
        let (content, raw_output) = match raw_content {
            Some(Value::Array(arr)) => (Some(arr.clone()), None),
            Some(other) if !other.is_null() => (None, Some(other.clone())),
            _ => (None, None),
        };
        let update = ToolUpdate {
            tool_call_id: tool_id,
            name: Some(tool_name.clone()),
            kind: Some(infer_claude_tool_kind(&tool_name).into()),
            status: Some(if is_error { "failed" } else { "completed" }.into()),
            title: Some(tool_name),
            path: None,
            locations: Vec::new(),
            raw_input,
            content,
            raw_output,
        };
        with_turn(ctx.turns, ctx.turn_id, |rt| {
            handle_tool_update(
                rt,
                ctx.turn_id,
                ctx.cwd,
                &update,
                false,
                &mut state.update_state,
            );
        });
    }
}

fn handle_claude_system_message(ctx: &AcpProtocolContext<'_>, msg: &Value) {
    match msg.get("subtype").and_then(Value::as_str).unwrap_or("") {
        "status" if msg.get("status").and_then(Value::as_str) == Some("compacting") => {
            with_turn(ctx.turns, ctx.turn_id, |rt| {
                rt.emit(
                    ctx.turn_id,
                    TurnEvent::Compaction {
                        status: "in_progress".into(),
                        summary: None,
                        meta: None,
                    },
                );
            });
        }
        "compact_boundary" => {
            let meta = msg
                .get("compact_metadata")
                .and_then(|m| m.get("pre_tokens"))
                .and_then(Value::as_f64)
                .map(|n| json!({ "beforeTokens": n }).to_string());
            with_turn(ctx.turns, ctx.turn_id, |rt| {
                rt.emit(
                    ctx.turn_id,
                    TurnEvent::Compaction {
                        status: "completed".into(),
                        summary: None,
                        meta,
                    },
                );
            });
        }
        "api_retry" => {
            let detail = msg
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Retrying API request");
            with_turn(ctx.turns, ctx.turn_id, |rt| {
                rt.emit(ctx.turn_id, TurnEvent::Status(detail.to_string()));
            });
        }
        _ => {}
    }
}

fn ensure_claude_session<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    ctx: &AcpProtocolContext<'_>,
    initial_session: Option<ClaudeSession>,
) -> Result<ClaudeSession, String> {
    let target_model = effective_claude_model(ctx.selection.model.as_deref());
    let target_effort = effective_claude_effort(ctx.selection.effort.as_deref(), None);

    let mut session = match initial_session {
        Some(existing) => existing,
        None => {
            write_json_line(
                writer,
                &json!({
                    "type": "control_request",
                    "request_id": "lane-init-1",
                    "request": { "subtype": "initialize" }
                }),
            )?;
            let mut sid = None;
            let _ = read_control_response(reader, "lane-init-1", &mut sid)?;
            ClaudeSession {
                session_id: sid.unwrap_or_default(),
                current_model: target_model.clone(),
                current_effort: target_effort,
                next_req_id: 2,
            }
        }
    };

    if session.current_model != target_model {
        let req_id = format!("lane-model-{}", session.next_req_id);
        session.next_req_id += 1;
        let model_value = target_model.as_deref().unwrap_or("default");
        write_json_line(
            writer,
            &json!({
                "type": "control_request",
                "request_id": req_id,
                "request": {
                    "subtype": "set_model",
                    "model": model_value
                },
            }),
        )?;
        let mut sid = (!session.session_id.is_empty()).then(|| session.session_id.clone());
        let _ = read_control_response(reader, &req_id, &mut sid)?;
        if let Some(s) = sid {
            session.session_id = s;
        }
        session.current_model = target_model;
    }

    Ok(session)
}

struct ActiveSteeringGuard<'a>(&'a AcpProtocolContext<'a>);
impl Drop for ActiveSteeringGuard<'_> {
    fn drop(&mut self) {
        with_turn(self.0.turns, self.0.turn_id, |turn| turn.steering = None);
    }
}

/// Runs one turn on a native `claude` CLI stream-json process, reusing warm sessions when provided.
pub(crate) fn run_claude_protocol_with_session<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    ctx: &AcpProtocolContext<'_>,
    initial_session: Option<ClaudeSession>,
) -> (AcpTurnStatus, Option<ClaudeSession>) {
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

    let mut session = match ensure_claude_session(reader, writer, ctx, initial_session) {
        Ok(s) => s,
        Err(err) => return fail(err),
    };

    if let Err(err) = write_json_line(
        writer,
        &json!({
            "type": "user",
            "message": { "role": "user", "content": ctx.prompt },
            "parent_tool_use_id": null,
            "session_id": session.session_id
        }),
    ) {
        return fail(err);
    }

    if ctx.interactive {
        if let Some(stdin) = ctx.steering_stdin.as_ref() {
            with_turn(ctx.turns, ctx.turn_id, |turn| {
                turn.steering = Some(SteeringChannel::new(
                    session.session_id.clone(),
                    stdin.clone(),
                    SteeringProtocol::ClaudeStreamUser,
                    Arc::new(Mutex::new(VecDeque::new())),
                ));
            });
        }
    }

    let mut state = ClaudeTurnState::new();
    let mut line = String::new();
    loop {
        if ctx.cancelled.load(Ordering::SeqCst) {
            return (AcpTurnStatus::Cancelled, None);
        }
        line.clear();
        let n = match reader.read_line(&mut line) {
            Ok(n) => n,
            Err(err) => return fail(format!("Claude stdout read error: {err}")),
        };
        if n == 0 {
            state.flush_think(ctx);
            return fail("Claude CLI closed stdout before returning a result".into());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if session.session_id.is_empty() {
            if let Some(sid) = msg
                .get("session_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                session.session_id = sid.to_string();
            }
        }

        match msg.get("type").and_then(Value::as_str).unwrap_or("") {
            "stream_event" => {
                if let Some(event) = msg.get("event") {
                    handle_claude_stream_event(ctx, event, &mut state);
                }
            }
            "assistant" => handle_claude_assistant_message(ctx, &msg, &mut state),
            "user" => handle_claude_user_tool_results(ctx, &msg, &mut state),
            "system" => handle_claude_system_message(ctx, &msg),
            "control_request" => {
                if let Err(status) =
                    handle_claude_control_request(writer, ctx, &session.session_id, &msg)
                {
                    return (status, None);
                }
            }
            "result" => {
                state.flush_think(ctx);
                if let Some(usage) = extract_claude_result_usage(&msg) {
                    with_turn(ctx.turns, ctx.turn_id, |rt| {
                        rt.emit(ctx.turn_id, TurnEvent::Usage(usage.to_string()));
                    });
                }
                let is_err = msg.get("is_error").and_then(Value::as_bool).unwrap_or(false)
                    || msg.get("subtype").and_then(Value::as_str) != Some("success");
                if is_err {
                    let detail = msg
                        .get("errors")
                        .and_then(Value::as_array)
                        .and_then(|arr| arr.first())
                        .and_then(Value::as_str)
                        .or_else(|| msg.get("result").and_then(Value::as_str))
                        .unwrap_or("Claude CLI turn failed")
                        .to_string();
                    return fail(detail);
                }
                if !state.emitted_any_text {
                    if let Some(res_text) = msg
                        .get("result")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        with_turn(ctx.turns, ctx.turn_id, |rt| {
                            rt.emit(ctx.turn_id, TurnEvent::Text(res_text.to_string()));
                        });
                    }
                }
                return (AcpTurnStatus::Completed, Some(session));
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
    use std::io::Cursor;
    use std::sync::atomic::AtomicBool;

    fn test_runtime(prompt: &str, cancelled: Arc<AtomicBool>) -> TurnRuntime {
        TurnRuntime::new(
            "demo".into(),
            "claude".into(),
            prompt.into(),
            cancelled,
            Arc::new(Mutex::new(None)),
        )
    }

    #[test]
    fn probes_claude_cli_models_including_fable_and_efforts() {
        let stdout = concat!(
            r#"{"type":"system","subtype":"hook_started","session_id":"s-1"}"#, "\n",
            r#"{"type":"control_response","response":{"subtype":"success","request_id":"lane-init-1","response":{"models":[{"value":"default","resolvedModel":"claude-opus-5-5","displayName":"Default (recommended)","supportedEffortLevels":["low","medium","high","xhigh","max"]},{"value":"opus","resolvedModel":"claude-opus-5-5","displayName":"Opus","supportedEffortLevels":["low","medium","high","xhigh","max"]},{"value":"fable","resolvedModel":"claude-fable-5-2","displayName":"Fable","supportedEffortLevels":["low","medium","high","xhigh","max"]},{"value":"sonnet","resolvedModel":"claude-sonnet-5-5","displayName":"Sonnet","supportedEffortLevels":["low","medium","high","xhigh","max"]},{"value":"haiku","resolvedModel":"claude-haiku-5-5","displayName":"Haiku","supportedEffortLevels":["low","medium","high","xhigh","max"]}]}}}"#, "\n",
        );
        let mut reader = Cursor::new(stdout.as_bytes());
        let mut written = Vec::new();
        let selects = probe_claude_stream(&mut reader, &mut written).unwrap();
        assert_eq!(selects.len(), 2);
        assert_eq!(selects[0].current, "default");
        let models: Vec<(&str, &str)> = selects[0]
            .options
            .iter()
            .map(|o| (o.value.as_str(), o.name.as_str()))
            .collect();
        assert_eq!(
            models,
            [
                ("default", "Default (recommended)"),
                ("opus", "Claude Opus 5.5"),
                ("fable", "Claude Fable 5.2"),
                ("sonnet", "Claude Sonnet 5.5"),
                ("haiku", "Claude Haiku 5.5"),
            ]
        );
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
            ]
        );
    }

    #[test]
    fn builds_claude_mcp_config_for_http_and_stdio_servers() {
        let servers = json!([
            { "type": "http", "name": "lane", "url": "http://127.0.0.1:43210/mcp", "headers": [{ "name": "X-Auth", "value": "tok" }] },
            { "name": "refs", "command": "/usr/local/bin/refs", "args": ["--stdio"], "env": [{ "name": "MODE", "value": "1" }] }
        ]);
        let cfg = build_claude_mcp_config(&servers).unwrap();
        assert_eq!(cfg["mcpServers"]["lane"]["type"], "http");
        assert_eq!(cfg["mcpServers"]["lane"]["headers"]["X-Auth"], "tok");
        assert_eq!(cfg["mcpServers"]["refs"]["type"], "stdio");
        assert_eq!(cfg["mcpServers"]["refs"]["args"], json!(["--stdio"]));
        assert_eq!(cfg["mcpServers"]["refs"]["env"]["MODE"], "1");
    }

    #[test]
    fn runs_claude_turn_with_streaming_tools_permissions_compaction_and_usage() {
        let cancelled = Arc::new(AtomicBool::new(false));
        let turns = Arc::new(Mutex::new(HashMap::from([(
            "turn-claude-1".to_string(),
            test_runtime("Refine screen", Arc::clone(&cancelled)),
        )])));
        let stdout = concat!(
            r#"{"type":"control_response","response":{"subtype":"success","request_id":"lane-init-1","response":{"models":[]}}}"#, "\n",
            r#"{"type":"system","subtype":"init","session_id":"sess-42"}"#, "\n",
            r#"{"type":"control_request","request_id":"perm-1","request":{"subtype":"can_use_tool","tool_name":"Edit","input":{"file_path":"/work/pages/home.html"},"tool_use_id":"tu-1"}}"#, "\n",
            r#"{"type":"control_request","request_id":"perm-2","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"find ~ -name '*.png'"},"tool_use_id":"tu-2"}}"#, "\n",
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Inspecting spacing"}}}"#, "\n",
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Done refining."}}}"#, "\n",
            r#"{"type":"assistant","session_id":"sess-42","message":{"content":[{"type":"tool_use","id":"tu-1","name":"Edit","input":{"file_path":"/work/pages/home.html"}},{"type":"text","text":"Done refining."}]}}"#, "\n",
            r#"{"type":"user","session_id":"sess-42","message":{"content":[{"type":"tool_result","tool_use_id":"tu-1","content":"ok"}]}}"#, "\n",
            r#"{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"auto","pre_tokens":180000}}"#, "\n",
            r#"{"type":"result","subtype":"success","is_error":false,"session_id":"sess-42","result":"Done refining.","total_cost_usd":0.04,"usage":{"input_tokens":1000,"output_tokens":300,"cache_read_input_tokens":500},"modelUsage":{"claude-fable-5-2":{"contextWindow":1000000}}}"#, "\n",
        );
        let empty = json!([]);
        let selection = AcpSelection {
            model: Some("fable".into()),
            effort: Some("high".into()),
        };
        let ctx = AcpProtocolContext {
            turns: &turns,
            turn_id: "turn-claude-1",
            mcp_servers: &empty,
            configured_model: None,
            allow_unadvertised_model: false,
            model_prefix: None,
            cwd: "/work",
            prompt: "Refine screen",
            selection: &selection,
            interactive: true,
            steering_stdin: None,
            auto_approve: true,
            cancelled: &cancelled,
        };
        let mut reader = Cursor::new(stdout.as_bytes());
        let mut written = Vec::new();
        let (status, sess) = run_claude_protocol_with_session(&mut reader, &mut written, &ctx, None);
        assert_eq!(status, AcpTurnStatus::Completed);
        let sess = sess.expect("warm claude session should be returned");
        assert_eq!(sess.session_id, "sess-42");

        let sent: Vec<Value> = String::from_utf8(written)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(sent[0]["request"]["subtype"], "initialize");
        assert_eq!(sent[1]["type"], "user");
        // perm-1 (Edit inside /work) allowed
        assert_eq!(sent[2]["response"]["request_id"], "perm-1");
        assert_eq!(sent[2]["response"]["response"]["behavior"], "allow");
        // perm-2 (find ~) denied by safety guardrail
        assert_eq!(sent[3]["response"]["request_id"], "perm-2");
        assert_eq!(sent[3]["response"]["response"]["behavior"], "deny");

        let guard = turns.lock().unwrap();
        let events = &guard["turn-claude-1"].events;
        let text: String = events
            .iter()
            .filter(|e| e.kind == AcpEventKind::Text)
            .map(|e| e.message.as_str())
            .collect();
        assert_eq!(text, "Done refining.");
        assert!(events
            .iter()
            .any(|e| e.tool_name.as_deref() == Some("change") && e.message.contains("pages/home.html")));
        assert!(events
            .iter()
            .any(|e| e.tool_name.as_deref() == Some("compaction") && e.tool_status.as_deref() == Some("completed")));
        assert!(events
            .iter()
            .any(|e| e.tool_name.as_deref() == Some("usage") && e.message.contains("\"contextSize\":1000000")));
    }

    #[test]
    fn warm_claude_session_sends_set_model_when_model_changes() {
        let cancelled = Arc::new(AtomicBool::new(false));
        let turns = Arc::new(Mutex::new(HashMap::from([(
            "turn-claude-2".to_string(),
            test_runtime("Next edit", Arc::clone(&cancelled)),
        )])));
        let stdout = concat!(
            r#"{"type":"control_response","response":{"subtype":"success","request_id":"lane-model-2","response":{"model":"claude-fable-5-2"}}}"#, "\n",
            r#"{"type":"result","subtype":"success","is_error":false,"session_id":"sess-42","result":"Switched!"}"#, "\n",
        );
        let empty = json!([]);
        let selection = AcpSelection {
            model: Some("fable".into()),
            effort: Some("high".into()),
        };
        let ctx = AcpProtocolContext {
            turns: &turns,
            turn_id: "turn-claude-2",
            mcp_servers: &empty,
            configured_model: None,
            allow_unadvertised_model: false,
            model_prefix: None,
            cwd: "/work",
            prompt: "Next edit",
            selection: &selection,
            interactive: true,
            steering_stdin: None,
            auto_approve: true,
            cancelled: &cancelled,
        };
        let mut reader = Cursor::new(stdout.as_bytes());
        let mut written = Vec::new();
        let (status, sess) = run_claude_protocol_with_session(
            &mut reader,
            &mut written,
            &ctx,
            Some(ClaudeSession {
                session_id: "sess-42".into(),
                current_model: Some("sonnet".into()),
                current_effort: Some("high".into()),
                next_req_id: 2,
            }),
        );
        assert_eq!(status, AcpTurnStatus::Completed);
        assert_eq!(sess.unwrap().current_model.as_deref(), Some("fable"));
        let sent: Vec<Value> = String::from_utf8(written)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(sent[0]["request"]["subtype"], "set_model");
        assert_eq!(sent[0]["request"]["model"], "fable");
        assert_eq!(sent[1]["type"], "user");
    }
}
