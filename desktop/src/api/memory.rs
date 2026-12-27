use super::*;
use serde::Serialize;

const PATH: &str = "/v1/personal/memory";
const RECALL_PATH: &str = "/v1/personal/recall";

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[cfg_attr(feature = "progress-replay", derive(Serialize))]
#[serde(rename_all = "snake_case")]
pub(crate) enum Retrieval {
    Literal,
    LiteralAndSentenceEmbedding,
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[cfg_attr(feature = "progress-replay", derive(Serialize))]
#[serde(rename_all = "snake_case")]
pub(crate) enum Match {
    Literal,
    Semantic,
    Source,
    Counterexample,
}

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Preference,
    Judgment,
    Inference,
}

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Origin {
    Http,
    Telegram,
}

#[derive(Clone, Deserialize, PartialEq)]
pub(crate) struct Record {
    pub event_ref: Uuid,
    pub session_ref: Option<Uuid>,
    pub origin: Origin,
    pub text: String,
    pub received_at_ms: i64,
    pub partial: bool,
    source_path: Option<String>,
    #[serde(default)]
    pub matches: Vec<Match>,
}

impl Record {
    pub(crate) fn has_source_link(&self, retrieval: Option<Retrieval>) -> bool {
        !self.event_ref.is_nil()
            && match &self.source_path {
                Some(path) => *path == source_path(self.event_ref),
                None => retrieval.is_none(),
            }
    }
}

#[derive(Clone, Deserialize)]
pub(crate) struct Memory {
    pub record_ref: Uuid,
    pub revision: u64,
    pub created_at_ms: Option<i64>,
    pub expires_at_ms: Option<i64>,
    pub kind: Kind,
    pub text: String,
    pub sources: Vec<Record>,
    pub counterexamples: Vec<Record>,
    pub correction: Option<Record>,
    #[serde(default)]
    pub matches: Vec<Match>,
}

#[derive(Deserialize)]
pub(crate) struct Page {
    schema_version: u32,
    pub retrieval: Option<Retrieval>,
    pub memories: Vec<Memory>,
    pub records: Vec<Record>,
    pub more: bool,
}

#[derive(Serialize)]
pub(crate) struct Fields {
    pub kind: Kind,
    pub text: String,
    pub source_refs: Vec<Uuid>,
    pub counterexample_refs: Vec<Uuid>,
}

#[derive(Serialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub(crate) enum Edit {
    Create(Fields),
    Replace {
        record_ref: Uuid,
        expected_revision: u64,
        #[serde(flatten)]
        fields: Fields,
    },
    Delete {
        record_ref: Uuid,
        expected_revision: u64,
    },
}

#[derive(Deserialize)]
struct Receipt {
    schema_version: u32,
    record_ref: Uuid,
    revision: u64,
}

#[derive(Clone, Copy)]
pub(crate) enum Failure {
    Conflict,
    Denied,
    Invalid,
    Unavailable,
}

fn read_memory<T: DeserializeOwned>(response: Response<ureq::Body>) -> Result<T, Failure> {
    use Failure::*;
    match response.status() {
        StatusCode::OK => read_json(response, StatusCode::OK).map_err(|_| Unavailable),
        StatusCode::CONFLICT => Err(Conflict),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => Err(Denied),
        StatusCode::BAD_REQUEST => Err(Invalid),
        _ => Err(Unavailable),
    }
}

fn source_path(event: Uuid) -> String {
    format!("{PATH}/source?event_ref={event}")
}

impl Client {
    pub(crate) fn memory_source(&self, event: Uuid) -> Option<Record> {
        if !self.personal || event.is_nil() {
            return None;
        }
        let response = self.get(&source_path(event)).ok()?;
        let source: Record = read_memory(response).ok()?;
        (source.event_ref == event
            && !source.partial
            && !source.text.is_empty()
            && source.received_at_ms > 0
            && source.session_ref != Some(Uuid::nil()))
        .then_some(source)
    }

    pub(crate) fn list_memory(&self, query: &str) -> Result<Page, Failure> {
        let mut path = if query.is_empty() { PATH } else { RECALL_PATH };
        let mut response = self.get_memory_page(path, query)?;
        // Core returns 404 for an unknown route. Authentication or transport
        // failures must clear the panel instead of silently switching endpoints.
        if path == RECALL_PATH && response.status() == StatusCode::NOT_FOUND {
            path = PATH;
            response = self.get_memory_page(path, query)?;
        }
        let mut page: Page = read_memory(response)?;
        if page.schema_version != 1 || (path == RECALL_PATH && page.retrieval.is_none()) {
            return Err(Failure::Unavailable);
        }
        if path == PATH {
            page.retrieval = None;
        }
        Ok(page)
    }

    fn get_memory_page(&self, path: &str, query: &str) -> Result<Response<ureq::Body>, Failure> {
        let request = self
            .agent
            .get(format!("{}{path}?limit=50", self.base))
            .header(header::AUTHORIZATION, self.authorization.clone());
        let request = if query.is_empty() {
            request
        } else {
            request.query("q", query)
        };
        request.call().map_err(|_| Failure::Unavailable)
    }

    pub(crate) fn record_memory(&self, edit: Edit) -> Result<(), Failure> {
        let (previous, revision) = match &edit {
            Edit::Create(_) => (None, 1),
            Edit::Replace {
                record_ref,
                expected_revision,
                ..
            }
            | Edit::Delete {
                record_ref,
                expected_revision,
            } => (
                Some(*record_ref),
                expected_revision.checked_add(1).ok_or(Failure::Invalid)?,
            ),
        };
        let response = self
            .agent
            .post(format!("{}{PATH}", self.base))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .send(serde_json::to_vec(&edit).map_err(|_| Failure::Invalid)?)
            .map_err(|_| Failure::Unavailable)?;
        let receipt: Receipt = read_memory(response)?;
        if receipt.schema_version != 1
            || Some(receipt.record_ref) == previous
            || receipt.revision != revision
        {
            return Err(Failure::Unavailable);
        }
        Ok(())
    }
}
