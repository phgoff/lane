use crate::paths::{
    augmented_path_env, configure_command_for_program, is_registry_id, resolve_binary_in_paths,
    McpServerConfig, McpTransport,
};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

const MCP_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// Metadata for one tool advertised by a local MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
pub struct McpToolInfo {
    /// Tool name (e.g. `get_context`, `list_projects`).
    pub name: String,
    /// Human-readable description from the server's `tools/list` response.
    pub description: String,
}

/// Formats one newline-delimited JSON-RPC 2.0 request per MCP stdio transport.
pub fn encode_jsonrpc_request(id: u64, method: &str, params: Value) -> Result<String, String> {
    let payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    serde_json::to_string(&payload).map_err(|e| format!("JSON-RPC encode error: {e}"))
}

/// Formats one JSON-RPC 2.0 notification (no `id`).
pub fn encode_jsonrpc_notification(method: &str, params: Value) -> Result<String, String> {
    let payload = json!({
        "jsonrpc": "2.0",
        "method": method,
        "params": params,
    });
    serde_json::to_string(&payload).map_err(|e| format!("JSON-RPC encode error: {e}"))
}

/// Parses `tools/list` result payload into `Vec<McpToolInfo>`.
pub fn parse_tools_list(result: &Value) -> Vec<McpToolInfo> {
    result
        .get("tools")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let name = item.get("name")?.as_str()?.to_string();
                    let description = item
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    Some(McpToolInfo { name, description })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Reads newline-delimited JSON-RPC messages from a reader-thread channel until a response
/// matching `expected_id` arrives or `timeout` elapses.
pub fn read_response_from_channel(
    rx: &Receiver<Result<Option<String>, String>>,
    expected_id: u64,
    timeout: Duration,
) -> Result<Value, String> {
    let deadline = Instant::now() + timeout;
    for _ in 0..512 {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return Err(format!(
                "MCP server timed out waiting for response id {expected_id} after {}ms",
                timeout.as_millis()
            ));
        };
        let line = match rx.recv_timeout(remaining) {
            Ok(Ok(Some(line))) => line,
            Ok(Ok(None)) => {
                return Err("MCP server closed stdout before responding".to_string());
            }
            Ok(Err(e)) => return Err(e),
            Err(RecvTimeoutError::Timeout) => {
                return Err(format!(
                    "MCP server timed out waiting for response id {expected_id} after {}ms",
                    timeout.as_millis()
                ));
            }
            Err(RecvTimeoutError::Disconnected) => {
                return Err("MCP server reader disconnected before responding".to_string());
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if msg.get("id").and_then(Value::as_u64) == Some(expected_id) {
            return rpc_result(&msg);
        }
    }
    Err(format!(
        "MCP server did not reply to request id {expected_id} within 512 messages"
    ))
}

/// Stdio MCP session holding persistent `stdin` and a background stdout line-reader channel
/// so buffered bytes are never dropped and stalled servers always trip `MCP_REQUEST_TIMEOUT`.
pub struct StdioMcpSession {
    child: Option<Child>,
    stdin: ChildStdin,
    stdout_rx: Receiver<Result<Option<String>, String>>,
    next_id: u64,
}

impl StdioMcpSession {
    fn spawn(server: &McpServerConfig) -> Result<Self, String> {
        if crate::acp_process::is_shutting_down() {
            return Err("Lane is shutting down".to_string());
        }
        let program = server.command.as_deref().unwrap_or_default().trim();
        let env = server.env.as_ref();
        let path = env.and_then(|vars| vars.get("PATH")).map(String::as_str);
        let resolved = resolve_binary_in_paths(program, path)
            .ok_or_else(|| format!("MCP command is missing or not executable: {program}"))?;
        let mut cmd =
            configure_command_for_program(&resolved, server.args.as_deref().unwrap_or_default());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        cmd.envs(env.into_iter().flatten())
            .env("PATH", augmented_path_env(path))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn MCP server `{program}`: {e}"))?;
        crate::acp_process::register_child_pgid(child.id());
        if crate::acp_process::is_shutting_down() {
            crate::acp_process::terminate_child(child);
            return Err("Lane is shutting down".to_string());
        }

        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            crate::acp_process::terminate_child(child);
            return Err("MCP stdio unavailable".to_string());
        };

        let (tx, stdout_rx) = mpsc::channel();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => {
                        let _ = tx.send(Ok(None));
                        break;
                    }
                    Ok(_) => {
                        if tx.send(Ok(Some(line.clone()))).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = tx.send(Err(format!("MCP stdio read failed: {e}")));
                        break;
                    }
                }
            }
        });

        Ok(Self {
            child: Some(child),
            stdin,
            stdout_rx,
            next_id: 1,
        })
    }

    fn write_line(&mut self, line: &str) -> Result<(), String> {
        writeln!(self.stdin, "{line}").map_err(|e| format!("MCP stdin write failed: {e}"))?;
        self.stdin
            .flush()
            .map_err(|e| format!("MCP stdin flush failed: {e}"))
    }

    pub fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        let line = encode_jsonrpc_notification(method, params)?;
        self.write_line(&line)
    }

    pub fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let line = encode_jsonrpc_request(id, method, params)?;
        self.write_line(&line)?;
        read_response_from_channel(&self.stdout_rx, id, MCP_REQUEST_TIMEOUT)
    }
}

impl Drop for StdioMcpSession {
    fn drop(&mut self) {
        if let Some(child) = self.child.take() {
            crate::acp_process::terminate_child(child);
        }
    }
}

const PROTOCOL_VERSION: &str = "2025-03-26";

fn initialize_params(protocol_version: &str) -> Value {
    json!({
        "protocolVersion": protocol_version,
        "clientInfo": { "name": "lane", "version": env!("CARGO_PKG_VERSION") },
        "capabilities": {}
    })
}

fn rpc_result(message: &Value) -> Result<Value, String> {
    if let Some(err) = message.get("error") {
        return Err(format!("MCP JSON-RPC error: {err}"));
    }
    message
        .get("result")
        .cloned()
        .ok_or_else(|| "MCP response omitted result".into())
}

pub fn acp_servers(servers: &[McpServerConfig]) -> Value {
    Value::Array(servers.iter().filter(|server| server.enabled && is_registry_id(&server.id) && server.validate().is_ok()).map(|server| {
        match server.transport {
            McpTransport::Stdio => {
                let command = server.command.as_deref().unwrap_or_default().trim();
                let path = server.env.as_ref().and_then(|env| env.get("PATH")).map(String::as_str);
                let program = resolve_binary_in_paths(command, path)
                    .map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| command.to_string());
                let mut env = server.env.clone().unwrap_or_default();
                env.insert("PATH".into(), augmented_path_env(path));
                let env: Vec<_> = env.into_iter().map(|(name, value)| json!({ "name": name, "value": value })).collect();
                json!({ "name": server.id, "command": program, "args": server.args.as_deref().unwrap_or_default(), "env": env })
            }
            McpTransport::Http => {
                let headers: Vec<_> = server
                    .headers
                    .as_ref()
                    .into_iter()
                    .flatten()
                    .map(|(name, value)| json!({ "name": name, "value": value }))
                    .collect();
                json!({
                    "type": "http", "name": server.id,
                    "url": server.url.as_deref().unwrap_or_default().trim(), "headers": headers,
                })
            }
        }
    }).collect())
}

struct HttpMcpSession<'a> {
    agent: ureq::Agent,
    url: &'a str,
    headers: BTreeMap<String, String>,
    session_id: Option<String>,
    protocol: String,
}

impl<'a> HttpMcpSession<'a> {
    fn new(url: &'a str, headers: BTreeMap<String, String>) -> Self {
        let agent = ureq::Agent::config_builder()
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_global(Some(MCP_REQUEST_TIMEOUT))
            .build()
            .new_agent();
        Self {
            agent,
            url,
            headers,
            session_id: None,
            protocol: PROTOCOL_VERSION.into(),
        }
    }

    fn post(&mut self, payload: &Value) -> Result<Value, String> {
        let expected_id = payload["id"].as_u64();
        let mut req = self.agent.post(self.url);
        for (name, value) in &self.headers {
            req = req.header(name.as_str(), value.as_str());
        }
        req = req.header("Accept", "application/json, text/event-stream");
        if let Some(session_id) = &self.session_id {
            req = req.header("Mcp-Session-Id", session_id);
        }
        if payload["method"] != "initialize" {
            req = req.header("MCP-Protocol-Version", &self.protocol);
        }
        let mut response = req
            .send_json(payload)
            .map_err(|err| format!("MCP HTTP request failed: {err}"))?;
        let status = response.status();
        if status.as_u16() == 401 || status.as_u16() == 403 {
            let auth_hint = response
                .headers()
                .get("www-authenticate")
                .and_then(|value| value.to_str().ok())
                .unwrap_or("");
            if auth_hint.to_ascii_lowercase().contains("bearer")
                || auth_hint.to_ascii_lowercase().contains("oauth")
                || auth_hint.to_ascii_lowercase().contains("resource_metadata")
            {
                return Err(format!(
                    "MCP HTTP returned {status}: server requires OAuth login in your agent CLI or an Authorization header."
                ));
            }
            return Err(format!(
                "MCP HTTP returned {status}: add an Authorization header (or sign in via your agent CLI)."
            ));
        }
        if !status.is_success() {
            return Err(format!("MCP HTTP returned {status}"));
        }
        if payload["method"] == "initialize" {
            self.session_id = response
                .headers()
                .get("mcp-session-id")
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
        }
        let Some(id) = expected_id else {
            return Ok(Value::Null);
        };
        let is_event_stream = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("text/event-stream"));
        if is_event_stream {
            let body = response
                .body_mut()
                .with_config()
                .limit(4 * 1024 * 1024)
                .reader();
            return read_event_response(BufReader::new(body), id);
        }
        let result: Value = response
            .body_mut()
            .read_json()
            .map_err(|err| format!("Invalid MCP HTTP response: {err}"))?;
        if result["id"].as_u64() != Some(id) {
            return Err("MCP HTTP response ID did not match the request".into());
        }
        rpc_result(&result)
    }
}

impl Drop for HttpMcpSession<'_> {
    fn drop(&mut self) {
        if let Some(session_id) = &self.session_id {
            let mut req = self.agent.delete(self.url);
            for (name, value) in &self.headers {
                req = req.header(name.as_str(), value.as_str());
            }
            let _ = req
                .header("Mcp-Session-Id", session_id)
                .header("MCP-Protocol-Version", &self.protocol)
                .config()
                .timeout_global(Some(Duration::from_secs(1)))
                .build()
                .call();
        }
    }
}

fn read_event_response(reader: impl BufRead, id: u64) -> Result<Value, String> {
    let mut data = String::new();
    for line in reader.lines() {
        let line = line.map_err(|err| format!("MCP event stream closed: {err}"))?;
        if let Some(part) = line.strip_prefix("data:") {
            data.push_str(part.strip_prefix(' ').unwrap_or(part));
            data.push('\n');
        } else if line.is_empty() && !data.is_empty() {
            if let Ok(message) = serde_json::from_str::<Value>(&data) {
                if message["id"].as_u64() == Some(id) {
                    return rpc_result(&message);
                }
            }
            data.clear();
        }
    }
    Err("MCP event stream ended before the response".into())
}

/// Connects a single unsaved draft and returns the tools advertised by that server.
pub fn test_server(server: &McpServerConfig) -> Result<Vec<McpToolInfo>, String> {
    server.validate()?;
    match server.transport {
        McpTransport::Stdio => {
            let mut session = StdioMcpSession::spawn(server)?;
            let initialized = session.request("initialize", initialize_params("2024-11-05"))?;
            negotiated_protocol(&initialized)?;
            session.notify("notifications/initialized", json!({}))?;
            list_advertised_tools(&initialized, |_, params| {
                session.request("tools/list", params)
            })
        }
        McpTransport::Http => {
            let mut session = HttpMcpSession::new(
                server.url.as_deref().unwrap_or_default().trim(),
                server.headers.clone().unwrap_or_default(),
            );
            let initialized = session.post(&json!({
                "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": initialize_params(PROTOCOL_VERSION),
            }))?;
            session.protocol = negotiated_protocol(&initialized)?.into();
            session.post(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))?;
            list_advertised_tools(&initialized, |id, params| {
                session.post(&json!({
                    "jsonrpc": "2.0", "id": id, "method": "tools/list", "params": params,
                }))
            })
        }
    }
}

fn negotiated_protocol(initialized: &Value) -> Result<&str, String> {
    initialized["protocolVersion"].as_str().filter(|version| !version.is_empty())
        .ok_or_else(|| "MCP initialize omitted protocolVersion".into())
}

fn list_advertised_tools(
    initialized: &Value,
    mut request: impl FnMut(u64, Value) -> Result<Value, String>,
) -> Result<Vec<McpToolInfo>, String> {
    let mut tools = Vec::new();
    if initialized["capabilities"].get("tools").is_none() {
        return Ok(tools);
    }
    let mut params = json!({});
    for id in 2..34 {
        let result = request(id, params)?;
        if !result["tools"].is_array() {
            return Err("MCP tools/list omitted the tools array".into());
        }
        tools.extend(parse_tools_list(&result));
        if let Some(cursor) = result["nextCursor"].as_str() {
            params = json!({ "cursor": cursor });
        } else {
            return Ok(tools);
        }
    }
    Err("MCP tools list exceeded 32 pages".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn stdio_draft_requires_initialization_before_reporting_success() {
        let server = McpServerConfig {
            name: "Draft".into(), transport: McpTransport::Stdio,
            command: Some("/bin/sh".into()),
            args: Some(vec!["-c".into(),
                r#"read -r request && echo '{"jsonrpc":"2.0","id":1,"result":{}}' && read -r notification"#.into()]),
            ..McpServerConfig::default()
        };
        let error = test_server(&server).expect_err("a malformed initialize reply must fail");
        assert!(error.contains("protocolVersion"), "{error}");
    }

    #[test]
    fn encodes_and_parses_mcp_protocol_frames() {
        let req = encode_jsonrpc_request(1, "tools/list", json!({})).unwrap();
        let v: Value = serde_json::from_str(&req).unwrap();
        assert_eq!(v["jsonrpc"], "2.0");
        assert_eq!(v["id"], 1);
        assert_eq!(v["method"], "tools/list");

        let (tx, rx) = mpsc::channel();
        for line in [
            "noisy log line\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"tools\":[{\"name\":\"get_context\",\"description\":\"Read project context\"}]}}\n",
        ] {
            tx.send(Ok(Some(line.to_string()))).unwrap();
        }
        let res = read_response_from_channel(&rx, 1, Duration::from_secs(1)).unwrap();
        let tools = parse_tools_list(&res);
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "get_context");
    }

    #[test]
    fn registry_injects_only_enabled_servers() {
        let servers: Vec<McpServerConfig> = serde_json::from_value(json!([
            {"id":"assets","name":"Assets","enabled":true,"transport":"stdio","command":"sh","args":["a b"],"env":{"A":"B"}},
            {"id":"design","name":"Design","enabled":true,"transport":"http","url":"https://example.com/mcp"},
            {"id":"disabled","name":"Disabled","enabled":false,"transport":"stdio","command":"sh"},
        ])).unwrap();
        let params = acp_servers(&servers);
        assert_eq!(params.as_array().unwrap().len(), 2);
        assert_eq!(params[0]["args"], json!(["a b"]));
        assert!(params[0]["env"]
            .as_array()
            .unwrap()
            .contains(&json!({"name":"A","value":"B"})));
        assert_eq!(
            params[1],
            json!({"type":"http","name":"design","url":"https://example.com/mcp","headers":[]})
        );
    }

    #[test]
    fn reads_matching_mcp_events_without_waiting_for_stream_close() {
        let stream = concat!(
            ": ping\n\n",
            "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\"}\n\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":7,\n",
            "data:  \"result\":{\"tools\":[]}}\n\n",
        );
        assert_eq!(
            read_event_response(stream.as_bytes(), 7).unwrap(),
            json!({"tools":[]})
        );
    }

    #[test]
    fn tests_a_draft_over_streamable_http_with_session_headers_and_pagination() {
        use tiny_http::{Header, Method, Response, Server, StatusCode};

        let listener = Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}/mcp", listener.server_addr());
        let server = thread::spawn(move || {
            for step in [
                "initialize",
                "notifications/initialized",
                "tools/list",
                "tools/list",
                "delete",
            ] {
                let mut request = listener
                    .recv_timeout(Duration::from_secs(3))
                    .unwrap()
                    .unwrap();
                assert_eq!(request.url(), "/mcp");
                if step != "initialize" {
                    assert!(request
                        .headers()
                        .iter()
                        .any(|h| h.field.equiv("mcp-session-id") && h.value == "test-session"));
                    assert!(request
                        .headers()
                        .iter()
                        .any(|h| h.field.equiv("mcp-protocol-version")
                            && h.value == PROTOCOL_VERSION));
                }
                if step == "delete" {
                    assert_eq!(request.method(), &Method::Delete);
                    request.respond(Response::empty(StatusCode(204))).unwrap();
                    return;
                }
                assert_eq!(request.method(), &Method::Post);
                let payload: Value = serde_json::from_reader(request.as_reader()).unwrap();
                assert_eq!(payload["method"], step);
                if step == "notifications/initialized" {
                    request.respond(Response::empty(StatusCode(202))).unwrap();
                    continue;
                }
                let result = if step == "initialize" {
                    json!({"protocolVersion": PROTOCOL_VERSION, "capabilities":{"tools":{}}})
                } else if payload["id"] == 2 {
                    json!({"tools":[{"name":"first"}],"nextCursor":"next"})
                } else {
                    assert_eq!(payload["params"]["cursor"], "next");
                    json!({"tools":[{"name":"second"}]})
                };
                let body = json!({"jsonrpc":"2.0", "id":payload["id"], "result":result});
                let response = if step == "initialize" {
                    Response::from_string(body.to_string())
                        .with_header(
                            Header::from_bytes("Content-Type", "application/json").unwrap(),
                        )
                        .with_header(Header::from_bytes("Mcp-Session-Id", "test-session").unwrap())
                } else {
                    Response::from_string(format!("event: message\ndata: {body}\n\n")).with_header(
                        Header::from_bytes("Content-Type", "text/event-stream").unwrap(),
                    )
                };
                request.respond(response).unwrap();
            }
        });

        let tools = test_server(&McpServerConfig {
            name: "Unsaved fixture".into(),
            transport: McpTransport::Http,
            url: Some(url),
            ..McpServerConfig::default()
        })
        .unwrap();
        assert_eq!(
            tools
                .iter()
                .map(|tool| tool.name.as_str())
                .collect::<Vec<_>>(),
            ["first", "second"]
        );
        server.join().unwrap();
    }

    #[test]
    fn times_out_cleanly_when_mcp_server_stalls() {
        let (_tx, rx) = mpsc::channel::<Result<Option<String>, String>>();
        let err = read_response_from_channel(&rx, 7, Duration::from_millis(30)).unwrap_err();
        assert!(err.contains("timed out"), "unexpected error: {err}");
    }

    #[test]
    fn http_server_forwards_custom_headers_and_explains_oauth_401() {
        use tiny_http::{Header, Response, Server, StatusCode};

        let server_cfg: McpServerConfig = serde_json::from_value(json!({
            "id": "taste",
            "name": "Taste",
            "enabled": true,
            "transport": "http",
            "url": "https://example.com/mcp",
            "headers": {"Authorization": "Bearer tok-123", "X-Team": "studio"}
        }))
        .unwrap();
        let acp = acp_servers(&[server_cfg]);
        assert_eq!(
            acp[0]["headers"],
            json!([
                {"name": "Authorization", "value": "Bearer tok-123"},
                {"name": "X-Team", "value": "studio"}
            ])
        );

        let listener = Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}/mcp", listener.server_addr());
        let handle = thread::spawn(move || {
            // Request 1: unauthorized -> 401 with Bearer challenge
            let req1 = listener.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();
            assert!(!req1.headers().iter().any(|h| h.field.equiv("authorization")));
            req1.respond(
                Response::empty(StatusCode(401)).with_header(
                    Header::from_bytes("WWW-Authenticate", r#"Bearer resource_metadata="https://example.com/.well-known/oauth-protected-resource""#).unwrap(),
                ),
            )
            .unwrap();

            // Request 2..4: authorized with custom header
            for step in ["initialize", "notifications/initialized", "tools/list"] {
                let mut req = listener.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();
                assert!(req
                    .headers()
                    .iter()
                    .any(|h| h.field.equiv("authorization") && h.value == "Bearer tok-123"));
                let payload: Value = serde_json::from_reader(req.as_reader()).unwrap();
                assert_eq!(payload["method"], step);
                if step == "notifications/initialized" {
                    req.respond(Response::empty(StatusCode(202))).unwrap();
                    continue;
                }
                let result = if step == "initialize" {
                    json!({"protocolVersion": PROTOCOL_VERSION, "capabilities": {"tools": {}}})
                } else {
                    json!({"tools": [{"name": "get_taste_pack"}]})
                };
                let body = json!({"jsonrpc": "2.0", "id": payload["id"], "result": result});
                req.respond(
                    Response::from_string(body.to_string())
                        .with_header(Header::from_bytes("Content-Type", "application/json").unwrap()),
                )
                .unwrap();
            }
        });

        let err = test_server(&McpServerConfig {
            name: "Protected".into(),
            transport: McpTransport::Http,
            url: Some(url.clone()),
            ..McpServerConfig::default()
        })
        .unwrap_err();
        assert!(err.contains("OAuth"), "expected OAuth guidance, got: {err}");

        let mut headers = BTreeMap::new();
        headers.insert("Authorization".into(), "Bearer tok-123".into());
        let tools = test_server(&McpServerConfig {
            name: "Protected".into(),
            transport: McpTransport::Http,
            url: Some(url),
            headers: Some(headers),
            ..McpServerConfig::default()
        })
        .unwrap();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "get_taste_pack");
        handle.join().unwrap();
    }
}
