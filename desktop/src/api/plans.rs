use super::*;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;

#[derive(Clone, Default, Deserialize, Serialize, PartialEq)]
pub(crate) struct Content {
    pub trading_logic: String,
    pub entry_exit_conditions: String,
    pub position_management: String,
}
impl Content {
    pub fn fields(&self) -> [&str; 3] {
        [
            &self.trading_logic,
            &self.entry_exit_conditions,
            &self.position_management,
        ]
    }
}

#[derive(Deserialize)]
pub(crate) struct Version {
    pub version_ref: Uuid,
    pub revision: u64,
    pub content: Content,
}
#[derive(Deserialize)]
pub(crate) struct Episode {
    pub episode_ref: Uuid,
    pub pinned_version_ref: Uuid,
    pub status: String,
    pub finished_at_ms: Option<i64>,
}
#[derive(Deserialize)]
pub(crate) struct Plan {
    pub view_ref: Uuid,
    pub created_at_ms: i64,
    pub kind: String,
    pub status: String,
    pub previous_version_ref: Option<Uuid>,
}
impl Plan {
    pub fn pending(&self) -> bool {
        matches!(self.status.as_str(), "proposed" | "deferred")
    }
    pub fn stale(&self, version: Option<Uuid>) -> bool {
        self.pending() && self.kind == "system_version" && self.previous_version_ref != version
    }
}
#[derive(Deserialize)]
pub(crate) struct History {
    session_ref: Uuid,
    system_ref: Uuid,
    pub version_ref: Option<Uuid>,
    pub plans: Vec<Plan>,
    #[serde(skip)]
    pub versions: Vec<Version>,
    #[serde(skip)]
    pub episodes: Vec<Episode>,
}
impl History {
    pub fn current(&self) -> Option<&Version> {
        self.versions
            .iter()
            .find(|v| Some(v.version_ref) == self.version_ref)
    }
}
#[derive(Deserialize)]
struct Page {
    session_ref: Uuid,
    system_ref: Uuid,
    version_ref: Option<Uuid>,
    versions: Vec<Version>,
    #[serde(default)]
    episodes: Vec<Episode>,
    next_cursor: Option<String>,
}
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum Draft {
    SystemVersion {
        content: Content,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        completed_episode_refs: Vec<Uuid>,
    },
    Arrangement {
        arrangement: Arrangement,
    },
}
#[derive(Serialize)]
pub(crate) struct Arrangement {
    pub judgment: String,
    pub capital: String,
    pub risk: String,
}

#[derive(Deserialize)]
struct Item {
    kind: String,
    item_ref: Uuid,
    status: String,
    intent: Intent,
}
#[derive(Deserialize)]
struct Intent {
    content: Option<Content>,
}
#[derive(Deserialize)]
pub(crate) struct View {
    pub view_ref: Uuid,
    pub text: String,
    current: bool,
    items: Vec<Item>,
    approve: Value,
}
impl View {
    fn valid(&self, id: Uuid) -> bool {
        let kinds = self
            .items
            .iter()
            .map(|i| i.kind.as_str())
            .collect::<Vec<_>>();
        self.view_ref == id
            && matches!(
                kinds.as_slice(),
                ["system_version"] | ["arrangement"] | ["system_version", "arrangement"]
            )
            && self.approve
                == json!({"kind":"record_system_confirmation", "args":{"view_ref":id,"decision":"approve",
                "items":self.items.iter().map(|i|json!({"kind":i.kind,"item_ref":i.item_ref})).collect::<Vec<_>>()}})
    }
    pub fn system_content(&self) -> Option<&Content> {
        self.items.first()?.intent.content.as_ref()
    }
    pub fn actionable(&self) -> bool {
        self.current
            && self
                .items
                .iter()
                .all(|i| matches!(i.status.as_str(), "proposed" | "deferred"))
    }
}
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Decision {
    Approve,
    Defer,
    Reject,
}
pub(crate) enum Action {
    Load,
    Open(Uuid),
    Present(Draft, Option<Uuid>),
    Decide(Uuid, Decision),
}
pub(crate) struct Snapshot {
    pub history: History,
    pub view: Option<View>,
    pub message: String,
}

const CONFLICT: &str = "版本或展示已变化，原计划不能继续确认。请刷新后核对。";
impl Client {
    fn get_plan_index(&self, session: Uuid) -> Result<History, String> {
        let h: History = read_json(
            self.get(&format!("/v1/sessions/{session}/plans"))?,
            StatusCode::OK,
        )?;
        if h.session_ref != session {
            return Err(CONFLICT.into());
        }
        Ok(h)
    }
    fn get_plan_view(&self, session: Uuid, id: Uuid) -> Result<View, String> {
        let view: View = read_json(
            self.get(&format!("/v1/sessions/{session}/views/{id}"))?,
            StatusCode::OK,
        )?;
        if !view.valid(id) {
            return Err(CONFLICT.into());
        }
        Ok(view)
    }
    fn submit_plan_command(
        &self,
        history: &History,
        request: Uuid,
        command: &Value,
    ) -> Result<Value, String> {
        let response = self
            .agent
            .post(format!("{}/v1/sessions/{}", self.base, history.session_ref))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .header("Idempotency-Key", request.to_string())
            .send(command.to_string().as_bytes())
            .map_err(request_error)?;
        let result: Value = read_json(response, StatusCode::OK)?;
        if result["session_ref"] != json!(history.session_ref)
            || result["system_ref"] != json!(history.system_ref)
        {
            return Err(CONFLICT.into());
        }
        Ok(result)
    }
    pub(crate) fn apply_plan_action(
        &self,
        session: Uuid,
        request: Uuid,
        action: Action,
    ) -> Result<Snapshot, String> {
        let mut history = self.get_plan_index(session)?;
        let mut message = String::new();
        let mut selected = None;
        let command = match action {
            Action::Load => None,
            Action::Open(id) => {
                selected = Some(id);
                None
            }
            Action::Present(draft, base) => {
                if matches!(draft, Draft::SystemVersion { .. }) && history.version_ref != base {
                    return Err(CONFLICT.into());
                }
                Some(json!(draft))
            }
            Action::Decide(id, decision) => {
                if !history
                    .plans
                    .iter()
                    .any(|p| p.view_ref == id && p.pending() && !p.stale(history.version_ref))
                {
                    return Err(CONFLICT.into());
                }
                let view = self.get_plan_view(session, id)?;
                if !view.actionable() {
                    return Err(CONFLICT.into());
                }
                let mut command = view.approve;
                command["args"]["decision"] = json!(decision);
                Some(command)
            }
        };
        if let Some(command) = command {
            let receipt = self.submit_plan_command(&history, request, &command)?;
            let base = history.version_ref;
            history = self.get_plan_index(session)?;
            match receipt["state"].as_str() {
                Some("presented") => {
                    if command["kind"] == "system_version" && history.version_ref != base {
                        return Err(CONFLICT.into());
                    }
                    selected = Some(
                        serde_json::from_value(receipt["approve"]["args"]["view_ref"].clone())
                            .map_err(|_| CONFLICT)?,
                    );
                }
                Some("confirmed" | "rejected" | "deferred" | "refused") => {
                    message = receipt["text"].as_str().ok_or(CONFLICT)?.to_owned();
                }
                _ => return Err(CONFLICT.into()),
            }
        }
        let view = if let Some(id) = selected {
            if !history.plans.iter().any(|p| p.view_ref == id) {
                return Err(CONFLICT.into());
            }
            Some(self.get_plan_view(session, id)?)
        } else {
            None
        };
        let base = format!("/v1/sessions/{session}?limit=100");
        let mut path = base.clone();
        let mut seen = HashSet::new();
        loop {
            let page: Page = read_json(self.get(&path)?, StatusCode::OK)?;
            if page.session_ref != session
                || page.system_ref != history.system_ref
                || page.version_ref != history.version_ref
            {
                return Err(CONFLICT.into());
            }
            history.versions.extend(page.versions);
            history.episodes.extend(page.episodes);
            let Some(cursor) = page.next_cursor else {
                break;
            };
            if !cursor
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
                || !seen.insert(cursor.clone())
            {
                return Err(CONFLICT.into());
            }
            path = format!("{base}&cursor={cursor}");
        }
        if history.version_ref.is_some() && history.current().is_none() {
            return Err(CONFLICT.into());
        }
        Ok(Snapshot {
            history,
            view,
            message,
        })
    }
}
