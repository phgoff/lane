use crate::acp::{AcpProtocolContext, TurnEvent};
use crate::acp_process::{with_turn, OneShotWaiter, TurnRuntime};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "camelCase")]
pub enum QuestionFieldKind {
    Text,
    Number,
    Integer,
    Boolean,
    Choice,
    Multiple,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
pub struct QuestionChoice {
    pub value: String,
    pub title: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
pub struct QuestionField {
    pub name: String,
    pub title: String,
    pub description: Option<String>,
    pub required: bool,
    pub kind: QuestionFieldKind,
    pub choices: Vec<QuestionChoice>,
    pub initial: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
pub struct AcpQuestion {
    pub id: String,
    pub title: String,
    pub fields: Vec<QuestionField>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FormRequest {
    session_id: String,
    mode: Option<String>,
    message: String,
    requested_schema: FormSchema,
}

#[derive(Debug, Deserialize)]
struct FormSchema {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    required: Vec<String>,
    properties: BTreeMap<String, Value>,
}

fn choices(schema: &Value, titled: &str) -> Option<Vec<QuestionChoice>> {
    if let Some(options) = schema.get(titled) {
        return options
            .as_array()?
            .iter()
            .map(|o| {
                Some(QuestionChoice {
                    value: o["const"].as_str()?.to_owned(),
                    title: o["title"].as_str()?.to_owned(),
                    description: o["description"].as_str().map(str::to_owned),
                })
            })
            .collect();
    }
    schema
        .get("enum")?
        .as_array()?
        .iter()
        .map(|v| {
            let value = v.as_str()?.to_owned();
            Some(QuestionChoice { title: value.clone(), value, description: None })
        })
        .collect()
}

fn field(name: &str, schema: &Value, required: bool) -> Option<QuestionField> {
    use QuestionFieldKind::*;
    let (kind, choices) = match schema["type"].as_str()? {
        "string" if schema.get("oneOf").is_some() || schema.get("enum").is_some() => (Choice, choices(schema, "oneOf")?),
        "string" => (Text, Vec::new()),
        "number" => (Number, Vec::new()),
        "integer" => (Integer, Vec::new()),
        "boolean" => (Boolean, Vec::new()),
        "array" => (Multiple, choices(&schema["items"], "anyOf")?),
        _ => return None,
    };
    let mut field = QuestionField {
        name: name.to_owned(),
        title: schema["title"].as_str().unwrap_or(name).to_owned(),
        description: schema["description"].as_str().map(str::to_owned),
        required,
        kind,
        choices,
        initial: Vec::new(),
    };
    if let Some(val) = schema.get("default").filter(|v| valid(&field, schema, v)) {
        field.initial = match kind {
            Text | Choice => val.as_str().into_iter().map(str::to_owned).collect(),
            Multiple => val.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect(),
            Boolean | Integer | Number => vec![val.to_string()],
        };
    }
    Some(field)
}

fn valid(field: &QuestionField, schema: &Value, value: &Value) -> bool {
    use QuestionFieldKind::*;
    let offered = |v: &Value| field.choices.iter().any(|c| v.as_str() == Some(&c.value));
    let within = |len: usize, min: &str, max: &str| {
        schema[min].as_u64().is_none_or(|m| len as u64 >= m)
            && schema[max].as_u64().is_none_or(|m| len as u64 <= m)
    };
    match field.kind {
        Text => value.as_str().is_some_and(|text| {
            within(text.chars().count(), "minLength", "maxLength")
                && schema["pattern"].as_str().is_none_or(|p| regex::Regex::new(p).is_ok_and(|re| re.is_match(text)))
        }),
        Choice => offered(value),
        Boolean => value.is_boolean(),
        Number | Integer => value.as_f64().is_some_and(|v| {
            (field.kind != Integer || v.fract() == 0.0)
                && schema["minimum"].as_f64().is_none_or(|m| v >= m)
                && schema["maximum"].as_f64().is_none_or(|m| v <= m)
        }),
        Multiple => value.as_array().is_some_and(|vals| {
            within(vals.len(), "minItems", "maxItems")
                && vals.iter().enumerate().all(|(i, v)| offered(v) && !vals[..i].contains(v))
        }),
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum Answer {
    Accept { content: Map<String, Value> },
    Decline,
    Cancel,
}

pub struct PendingQuestion {
    question: AcpQuestion,
    schema: FormSchema,
    waiter: OneShotWaiter<Answer>,
}

impl PendingQuestion {
    pub fn wake(&self) {
        self.waiter.wake();
    }

    fn respond(&self, answer: Answer) -> Result<(), String> {
        if let Answer::Accept { content } = &answer {
            if content.keys().any(|name| !self.schema.properties.contains_key(name)) {
                return Err("The answer contains an unknown field.".into());
            }
            for f in &self.question.fields {
                match content.get(&f.name) {
                    Some(v) if !valid(f, &self.schema.properties[&f.name], v) => {
                        return Err(format!("Check your answer to {}.", f.title));
                    }
                    None if f.required => return Err(format!("Answer {}.", f.title)),
                    _ => {}
                }
            }
        }
        self.waiter.set(answer, "This question already has an answer.")
    }
}

pub fn respond(
    turns: &Mutex<HashMap<String, TurnRuntime>>,
    turn_id: &str,
    question_id: &str,
    response: &str,
) -> Result<(), String> {
    let answer = serde_json::from_str(response).map_err(|_| "Invalid question response")?;
    let turns = turns.lock().map_err(|_| "Turn store unavailable")?;
    let pending = turns
        .get(turn_id)
        .filter(|turn| !turn.cancelled.load(Ordering::Acquire))
        .and_then(|turn| turn.question.as_ref())
        .filter(|pending| pending.question.id == question_id)
        .ok_or("This question is no longer open.")?;
    pending.respond(answer)
}

pub fn ask(ctx: &AcpProtocolContext<'_>, session_id: &str, params: &Value) -> Value {
    let decline = json!({ "action": "decline" });
    if !ctx.interactive {
        return decline;
    }
    let Ok(request) = serde_json::from_value::<FormRequest>(params.clone()) else {
        return decline;
    };
    let schema = request.requested_schema;
    if request.session_id != session_id
        || request.mode.as_deref().is_some_and(|mode| mode != "form")
        || schema.kind != "object"
        || schema.required.iter().any(|name| !schema.properties.contains_key(name))
    {
        return decline;
    }
    let Some(fields) = schema
        .properties
        .iter()
        .map(|(name, shape)| field(name, shape, schema.required.contains(name)))
        .collect::<Option<Vec<_>>>()
    else {
        return decline;
    };

    let pending = {
        let Ok(mut turns) = ctx.turns.lock() else { return decline };
        let Some(turn) = turns.get_mut(ctx.turn_id) else { return decline };
        if ctx.cancelled.load(Ordering::Acquire) {
            return json!({ "action": "cancel" });
        }
        let question = AcpQuestion {
            id: format!("question-{}", turn.events.len() + 1),
            title: request.message,
            fields,
        };
        turn.emit(ctx.turn_id, TurnEvent::Question(question.clone()));
        let pending = Arc::new(PendingQuestion {
            question,
            schema,
            waiter: OneShotWaiter::default(),
        });
        turn.question = Some(Arc::clone(&pending));
        pending
    };
    let answer = pending
        .waiter
        .wait(ctx.cancelled, None, |ans| ans.and_then(|a| serde_json::to_value(a).ok()))
        .ok()
        .flatten();
    with_turn(ctx.turns, ctx.turn_id, |turn| {
        turn.question = None;
        turn.changed.notify(usize::MAX);
    });
    answer.unwrap_or_else(|| json!({ "action": "cancel" }))
}
