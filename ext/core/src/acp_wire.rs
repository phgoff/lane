//! ACP v1 JSON-RPC framing shared by the catalog probe and interactive turns.
use crate::acp::PermissionDecision;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Write;

pub const INITIALIZE: u64 = 1;
pub const OPEN_SESSION: u64 = 2;
pub const FIRST_PROMPT: u64 = 3;
pub const TURN_IDS: u64 = 3;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TurnRequest {
    Model,
    Effort,
    Prompt,
}

impl TurnRequest {
    pub fn rpc_id(self, base: u64) -> u64 {
        base + match self {
            Self::Prompt => 0,
            Self::Model => 1,
            Self::Effort => 2,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Id {
    Number(i64),
    Text(String),
}

impl std::fmt::Display for Id {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Number(n) => n.fmt(f),
            Self::Text(s) => serde_json::to_string(s)
                .map_err(|_| std::fmt::Error)?
                .fmt(f),
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "method", content = "params", rename_all_fields = "camelCase")]
pub enum Request<'a> {
    #[serde(rename = "initialize")]
    Initialize {
        protocol_version: u8,
        client_capabilities: Capabilities,
    },
    #[serde(rename = "session/new")]
    Open {
        cwd: &'a str,
        mcp_servers: &'a Value,
    },
    #[serde(rename = "session/set_model")]
    Model {
        session_id: &'a str,
        model_id: &'a str,
    },
    #[serde(rename = "session/set_config_option")]
    Configure {
        session_id: &'a str,
        config_id: &'a str,
        value: &'a str,
    },
    #[serde(rename = "session/prompt")]
    Prompt(Prompt<'a>),
    #[serde(rename = "_session/steering")]
    Steer(Prompt<'a>),
}
#[derive(Serialize)]
pub struct Capabilities {
    #[serde(skip_serializing_if = "Option::is_none")]
    elicitation: Option<Elicitation>,
    session: SessionCapabilities,
}
#[derive(Serialize)]
struct Elicitation {
    form: Empty,
}
#[derive(Serialize)]
struct SessionCapabilities {
    compaction: Empty,
}
#[derive(Serialize)]
struct Empty {}

impl Request<'_> {
    pub fn initialize(interactive: bool) -> Self {
        Self::Initialize {
            protocol_version: 1,
            client_capabilities: Capabilities {
                elicitation: interactive.then_some(Elicitation { form: Empty {} }),
                session: SessionCapabilities {
                    compaction: Empty {},
                },
            },
        }
    }
    pub fn send(&self, writer: &mut impl Write, id: impl Serialize) -> Result<(), String> {
        #[derive(Serialize)]
        struct Rpc<'a, I> {
            jsonrpc: &'static str,
            id: I,
            #[serde(flatten)]
            call: &'a Request<'a>,
        }
        write_line(
            writer,
            &Rpc {
                jsonrpc: "2.0",
                id,
                call: self,
            },
        )
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt<'a> {
    session_id: &'a str,
    prompt: [Content<'a>; 1],
}
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Content<'a> {
    Text { text: &'a str },
}
impl<'a> Prompt<'a> {
    pub fn new(session_id: &'a str, text: &'a str) -> Self {
        Self {
            session_id,
            prompt: [Content::Text { text }],
        }
    }
}

pub fn reply(writer: &mut impl Write, id: Id, result: impl Serialize) -> Result<(), String> {
    #[derive(Serialize)]
    struct Reply<R> {
        jsonrpc: &'static str,
        id: Id,
        result: R,
    }
    write_line(
        writer,
        &Reply {
            jsonrpc: "2.0",
            id,
            result,
        },
    )
}

fn write_line(writer: &mut impl Write, frame: &impl Serialize) -> Result<(), String> {
    // Serialize the entire line before taking the shared child stdin writer.
    let mut bytes = serde_json::to_vec(frame).map_err(|e| format!("Encode ACP frame: {e}"))?;
    bytes.push(b'\n');
    writer
        .write_all(&bytes)
        .and_then(|_| writer.flush())
        .map_err(|e| format!("Write ACP stdin: {e}"))
}

#[derive(Deserialize, Debug)]
enum Method {
    #[serde(rename = "session/update")]
    Update,
    #[serde(rename = "session/request_permission")]
    Permission,
    #[serde(rename = "elicitation/create")]
    Question,
    #[serde(other)]
    Extension,
}
pub enum Incoming {
    Reply(Id, Result<Value, Value>),
    Update(SessionChange),
    Permission(Id, PermissionParams),
    Question(Id, Value),
    Extension,
}

impl Incoming {
    pub fn parse(line: &str) -> Result<Self, String> {
        #[derive(Deserialize)]
        struct Frame {
            jsonrpc: Option<String>,
            method: Option<Method>,
            id: Option<Id>,
            #[serde(default, deserialize_with = "present")]
            result: Option<Value>,
            #[serde(default, deserialize_with = "present")]
            error: Option<Value>,
            #[serde(default)]
            params: Value,
        }
        fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
            Value::deserialize(d).map(Some)
        }
        if !line.trim_start().starts_with('{') {
            return Err("ACP frame must be a JSON object".into());
        }
        let frame: Frame =
            serde_json::from_str(line).map_err(|e| format!("Invalid ACP frame: {e}"))?;
        if frame.jsonrpc.as_deref().is_some_and(|v| v != "2.0") {
            return Err("Unsupported ACP JSON-RPC version".into());
        }
        match (frame.method, frame.id, frame.result, frame.error) {
            (Some(Method::Permission | Method::Question), None, _, _) => {
                Err("ACP request omitted its id".into())
            }
            (Some(Method::Update), None, None, None) => {
                let mut params = frame.params;
                let update = params.get_mut("update").map(Value::take).unwrap_or(params);
                SessionChange::parse(update).map(Self::Update)
            }
            (Some(Method::Question), Some(id), None, None) => Ok(Self::Question(id, frame.params)),
            (Some(Method::Permission), Some(id), None, None) => {
                serde_json::from_value(frame.params)
                    .map(|p| Self::Permission(id, p))
                    .map_err(|e| format!("Invalid ACP permission request: {e}"))
            }
            (Some(Method::Extension), _, None, None) => Ok(Self::Extension),
            (None, Some(id), Some(result), None) => Ok(Self::Reply(id, Ok(result))),
            (None, Some(id), None, Some(error)) => Ok(Self::Reply(id, Err(error))),
            _ => Err("Invalid ACP request or response envelope".into()),
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "sessionUpdate", rename_all = "snake_case")]
pub enum SessionChange {
    AgentMessageChunk {
        content: Chunk,
    },
    AgentThoughtChunk {
        content: Chunk,
    },
    #[serde(rename_all = "camelCase")]
    ConfigOptionUpdate {
        config_options: Option<Value>,
    },
    UsageUpdate(Value),
    ToolCall(ToolUpdate),
    ToolCallUpdate(ToolUpdate),
    CompactionUpdate(Value),
    CompactionSummaryChunk(Value),
    AvailableCommandsUpdate,
    #[serde(skip)]
    Other(String),
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolUpdate {
    pub tool_call_id: Option<String>,
    pub name: Option<String>,
    pub kind: Option<String>,
    pub status: Option<String>,
    pub title: Option<String>,
    pub path: Option<String>,
    #[serde(default)]
    pub locations: Vec<Location>,
    pub raw_input: Option<Value>,
    #[serde(default)]
    pub content: Option<Vec<Value>>,
    pub raw_output: Option<Value>,
}
#[derive(Deserialize)]
pub struct Location {
    pub path: Option<String>,
}
#[derive(Deserialize)]
pub struct Chunk {
    // Non-text content blocks (image, audio and resource) have no text.
    pub text: Option<String>,
}
impl SessionChange {
    fn parse(value: Value) -> Result<Self, String> {
        let tag = value
            .get("sessionUpdate")
            .and_then(Value::as_str)
            .unwrap_or("");
        match tag {
            "agent_message_chunk"
            | "agent_thought_chunk"
            | "config_option_update"
            | "usage_update"
            | "tool_call"
            | "tool_call_update"
            | "compaction_update"
            | "compaction_summary_chunk" => serde_json::from_value(value)
                .map_err(|e| format!("Invalid ACP session/update: {e}")),
            "available_commands_update" => Ok(Self::AvailableCommandsUpdate),
            _ => Ok(Self::Other(value["message"].as_str().unwrap_or(tag).into())),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Initialized {
    protocol_version: u32,
    pub agent_info: Option<AgentInfo>,
}
#[derive(Deserialize)]
pub struct AgentInfo {
    pub name: String,
}
impl Initialized {
    pub fn parse(value: Value) -> Result<Self, String> {
        let result: Self = serde_json::from_value(value)
            .map_err(|e| format!("Invalid ACP initialize result: {e}"))?;
        if result.protocol_version != 1 {
            return Err(format!(
                "Unsupported ACP protocol version {}",
                result.protocol_version
            ));
        }
        Ok(result)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub session_id: String,
    pub config_options: Option<Value>,
    pub models: Option<Value>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PermissionParams {
    pub tool_call: Option<Tool>,
    pub tool_name: Option<String>,
    pub path: Option<String>,
    pub options: Option<Vec<PermissionOption>>,
}
#[derive(Deserialize)]
pub struct Tool {
    pub title: Option<String>,
    pub path: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    kind: String,
    option_id: String,
}

#[derive(Serialize)]
#[serde(tag = "outcome", rename_all = "lowercase")]
pub enum PermissionOutcome<'a> {
    Selected {
        #[serde(rename = "optionId")]
        option_id: &'a str,
    },
    Cancelled,
}
#[derive(Serialize)]
#[serde(untagged)]
pub enum PermissionReply<'a> {
    Standard { outcome: PermissionOutcome<'a> },
    Legacy(PermissionOutcome<'a>),
}

impl PermissionParams {
    pub fn outcome(&self, decision: PermissionDecision) -> PermissionReply<'_> {
        use PermissionDecision::*;
        let selected = |id| PermissionOutcome::Selected { option_id: id };
        if let Some(options) = &self.options {
            let find = |kind| {
                options
                    .iter()
                    .find(|o| o.kind == kind)
                    .map(|o| o.option_id.as_str())
            };
            let id = match decision {
                AllowAlways => find("allow_always").or_else(|| find("allow_once")),
                AllowOnce => find("allow_once"),
                Deny => None,
            };
            PermissionReply::Standard {
                outcome: id.map_or(PermissionOutcome::Cancelled, selected),
            }
        } else {
            PermissionReply::Legacy(match decision {
                AllowAlways => selected("allow_always"),
                AllowOnce => selected("allow_once"),
                Deny => PermissionOutcome::Cancelled,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn initialize_advertises_session_compaction_capability() {
        let mut buf = Vec::new();
        Request::initialize(true).send(&mut buf, INITIALIZE).unwrap();
        let frame: Value = serde_json::from_slice(&buf).unwrap();
        assert_eq!(frame["method"], "initialize");
        assert_eq!(
            frame["params"]["clientCapabilities"]["session"]["compaction"],
            json!({})
        );
        assert_eq!(
            frame["params"]["clientCapabilities"]["elicitation"]["form"],
            json!({})
        );
    }

    #[test]
    fn parses_compaction_and_available_commands_session_updates() {
        let update_line = json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "compaction_update",
                    "status": "in_progress",
                    "beforeTokens": 248000
                }
            }
        })
        .to_string();
        match Incoming::parse(&update_line).unwrap() {
            Incoming::Update(SessionChange::CompactionUpdate(val)) => {
                assert_eq!(val["status"], "in_progress");
                assert_eq!(val["beforeTokens"], 248000);
            }
            _ => panic!("expected CompactionUpdate"),
        }

        let chunk_line = json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "compaction_summary_chunk",
                    "content": { "type": "text", "text": "Summary part 1" }
                }
            }
        })
        .to_string();
        match Incoming::parse(&chunk_line).unwrap() {
            Incoming::Update(SessionChange::CompactionSummaryChunk(val)) => {
                assert_eq!(val["content"]["text"], "Summary part 1");
            }
            _ => panic!("expected CompactionSummaryChunk"),
        }

        let cmds_line = json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "available_commands_update",
                    "availableCommands": [{ "name": "compact", "description": "Compact context" }]
                }
            }
        })
        .to_string();
        match Incoming::parse(&cmds_line).unwrap() {
            Incoming::Update(SessionChange::AvailableCommandsUpdate) => {}
            _ => panic!("expected AvailableCommandsUpdate"),
        }
    }
}
