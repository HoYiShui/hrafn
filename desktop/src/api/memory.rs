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

#[derive(Clone, Copy, Deserialize)]
#[cfg_attr(feature = "progress-replay", derive(Serialize))]
#[serde(rename_all = "snake_case")]
pub(crate) enum Scoring {
    Complete,
    Partial,
    Unavailable,
}

#[derive(Deserialize)]
#[cfg_attr(feature = "progress-replay", derive(Serialize))]
pub(crate) struct Coverage {
    pub scoring: Scoring,
    pub candidate_limit: bool,
    pub more_matches: bool,
}

#[derive(Deserialize)]
pub(crate) struct Page {
    schema_version: u32,
    pub retrieval: Option<Retrieval>,
    pub memories: Vec<Memory>,
    pub records: Vec<Record>,
    pub more: bool,
    pub coverage: Option<Coverage>,
}

impl Page {
    pub(crate) fn retrieval_summary(&self) -> String {
        let mut labels = vec![match (self.retrieval, self.coverage.as_ref()) {
            (None, _) => "旧版 Core · 记忆搜索",
            (Some(Retrieval::Literal), _) => "仅字面检索 · 无可用语义评分",
            (_, Some(c)) => match c.scoring {
                Scoring::Partial => "字面与语义检索 · 部分候选未评分，可能漏检",
                Scoring::Complete => "字面与语义检索 · 本批候选均已评分",
                Scoring::Unavailable => "无可用语义评分",
            },
            (_, None) => "字面与语义检索 · 旧版 Core 未报告评分覆盖",
        }];
        if let Some(c) = &self.coverage {
            if c.candidate_limit {
                labels.push("语义候选已截断");
            }
            if c.more_matches {
                labels.push("还有匹配内容，请缩小范围");
            }
        } else if self.more {
            labels.push("结果不完整");
        }
        labels.join(" · ")
    }
}

#[test]
fn recall_summary_distinguishes_legacy_pages_and_missing_scores() {
    let mut value = serde_json::json!({
        "schema_version": 1, "records": [], "memories": [], "more": true,
    });
    let summary = |page| {
        serde_json::from_value::<Page>(page)
            .unwrap()
            .retrieval_summary()
    };
    assert_eq!(summary(value.clone()), "旧版 Core · 记忆搜索 · 结果不完整");
    value["retrieval"] = "literal_and_sentence_embedding".into();
    assert_eq!(
        summary(value.clone()),
        "字面与语义检索 · 旧版 Core 未报告评分覆盖 · 结果不完整"
    );
    value["coverage"] = serde_json::json!({
        "scoring": "partial", "candidate_limit": false, "more_matches": false,
    });
    assert_eq!(
        summary(value.clone()),
        "字面与语义检索 · 部分候选未评分，可能漏检"
    );
    value["coverage"]["candidate_limit"] = true.into();
    value["coverage"]["more_matches"] = true.into();
    assert_eq!(
        summary(value),
        "字面与语义检索 · 部分候选未评分，可能漏检 · 语义候选已截断 · 还有匹配内容，请缩小范围"
    );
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
            page.coverage = None;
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
