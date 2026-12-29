use super::*;

pub(crate) mod analysis;
pub(crate) mod export;
pub(crate) mod samples;
use serde::Serialize;
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Status {
    Queued,
    Running,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Highlight {
    pub instrument: String,
    pub samples: u64,
    pub median_24h_pct: String,
    pub median_7d_pct: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub(crate) struct Study {
    pub task_ref: Uuid,
    pub revision: u64,
    pub status: Status,
    pub instruments: Vec<String>,
    pub interval: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub lookback_days: u64,
    pub include_volume: bool,
    pub completed_pages: u64,
    pub total_pages: u64,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub highlights: Vec<Highlight>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

fn valid_median(value: &str) -> bool {
    let Some((whole, fraction)) = value.strip_prefix('-').unwrap_or(value).split_once('.') else {
        return false;
    };
    !whole.is_empty()
        && (whole == "0" || !whole.starts_with('0'))
        && whole.bytes().all(|b| b.is_ascii_digit())
        && fraction.len() == 6
        && fraction.bytes().all(|b| b.is_ascii_digit())
}

impl Study {
    fn valid(&self) -> bool {
        let mut instruments = HashSet::new();
        !self.task_ref.is_nil()
            && self.revision > 0
            && (1..=3).contains(&self.instruments.len())
            && self.instruments.iter().all(|name| {
                matches!(name.as_str(), "BTC" | "ETH" | "SOL") && instruments.insert(name)
            })
            // Older reports only carry a text summary.
            && (self.highlights.is_empty()
                || (self.status == Status::Completed
                    && self.highlights.len() == self.instruments.len()
                    && self.highlights.iter().zip(&self.instruments).all(|(h, name)| {
                        h.instrument == *name
                            && (1..=20).contains(&h.samples)
                            && valid_median(&h.median_24h_pct)
                            && valid_median(&h.median_7d_pct)
                    })))
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, serde::Serialize)]
pub(crate) struct StudyLink {
    pub session_ref: Uuid,
    pub task_ref: Uuid,
    pub revision: u64,
    pub instruments: Vec<String>,
    pub interval: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

impl Client {
    pub(crate) fn shares_connection(&self, other: &Self) -> bool {
        self.base == other.base && self.authorization == other.authorization
    }
}

#[derive(Serialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub(crate) enum Change {
    Cancel {
        expected_revision: u64,
    },
    Retry {
        expected_revision: u64,
    },
    Extend {
        expected_revision: u64,
        instruments: Vec<String>,
        include_volume: bool,
    },
    Update {
        expected_revision: u64,
        instruments: Vec<String>,
        include_volume: bool,
        lookback_days: u16,
    },
}

#[derive(Clone, Copy, Serialize)]
pub(crate) struct PersonalBinding {
    pub personal_ref: Uuid,
    pub source_ref: Uuid,
}

#[derive(Deserialize)]
struct List {
    schema_version: u64,
    studies: Vec<Study>,
    next_before: Option<u64>,
}

#[derive(Deserialize)]
struct StudyResponse {
    schema_version: Option<u64>,
    study: Study,
}

impl StudyResponse {
    fn into_study(self, task: Uuid) -> Result<Study, Failure> {
        if self.schema_version.is_some_and(|version| version != 1)
            || self.study.task_ref != task
            || !self.study.valid()
        {
            return Err(Failure::Unavailable);
        }
        Ok(self.study)
    }
}

pub(crate) enum Failure {
    Denied,
    Conflict,
    Unavailable,
}

fn read<T: DeserializeOwned>(response: Response<ureq::Body>) -> Result<T, Failure> {
    match response.status() {
        StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND => {
            Err(Failure::Denied)
        }
        StatusCode::CONFLICT => Err(Failure::Conflict),
        _ => read_json(response, StatusCode::OK).map_err(|_| Failure::Unavailable),
    }
}

impl Client {
    pub(crate) fn list_studies(&self, session: Uuid) -> Result<Vec<Study>, Failure> {
        let base = format!("/v1/sessions/{session}/studies");
        let mut path = base.clone();
        let mut before = u64::MAX;
        let mut studies = Vec::new();
        let mut ids = HashSet::new();
        loop {
            let page: List = read(self.get(&path).map_err(|_| Failure::Unavailable)?)?;
            if page.schema_version != 1
                || page
                    .studies
                    .iter()
                    .any(|s| !s.valid() || !ids.insert(s.task_ref))
            {
                return Err(Failure::Unavailable);
            }
            studies.extend(page.studies);
            let Some(next) = page.next_before else {
                return Ok(studies);
            };
            if next == 0 || next >= before {
                return Err(Failure::Unavailable);
            }
            before = next;
            path = format!("{base}?before={next}");
        }
    }

    pub(crate) fn read_personal_study(
        &self,
        session: Uuid,
        task: Uuid,
        binding: PersonalBinding,
    ) -> Result<Study, Failure> {
        let path = format!(
            "/v1/sessions/{session}/studies/{task}?personal_ref={}&source_ref={}",
            binding.personal_ref, binding.source_ref,
        );
        let response: StudyResponse = read(self.get(&path).map_err(|_| Failure::Unavailable)?)?;
        response.into_study(task)
    }

    pub(crate) fn update_study(
        &self,
        session: Uuid,
        task: Uuid,
        change: Change,
        binding: Option<PersonalBinding>,
    ) -> Result<Study, Failure> {
        #[derive(Serialize)]
        struct Request {
            #[serde(flatten)]
            change: Change,
            #[serde(skip_serializing_if = "Option::is_none")]
            personal: Option<PersonalBinding>,
        }
        let body = Request {
            change,
            personal: binding,
        };
        let response = self
            .agent
            .post(format!(
                "{}/v1/sessions/{session}/studies/{task}",
                self.base
            ))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .send(serde_json::to_vec(&body).map_err(|_| Failure::Unavailable)?)
            .map_err(|_| Failure::Unavailable)?;
        let update: StudyResponse = read(response)?;
        update.into_study(task)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_statistics_require_complete_ordered_results_but_allow_legacy_text() {
        let mut study: Study = serde_json::from_value(serde_json::json!({
            "task_ref": "3d6c394d-81d3-4af8-930c-ce17f0116578", "revision": 3,
            "status":"completed", "instruments":["BTC","ETH"], "interval":"4h",
            "start_ms":14400000,"end_ms":28800000,"lookback_days":365,"include_volume":true,
            "completed_pages":46,"total_pages":46,"summary":"旧版摘要","created_at_ms":1,"updated_at_ms":2
        })).unwrap();
        assert!(study.valid());
        for name in ["BTC", "ETH"] {
            study.highlights.push(Highlight {
                instrument: name.into(),
                samples: 20,
                median_24h_pct: "-0.000000".into(),
                median_7d_pct: "10.250000".into(),
            });
        }
        assert!(study.valid());
        study.status = Status::Failed;
        assert!(!study.valid());
        study.status = Status::Completed;
        study.highlights.reverse();
        assert!(!study.valid());
        study.highlights.reverse();
        for count in [0, 21] {
            study.highlights[0].samples = count;
            assert!(!study.valid());
        }
        study.highlights[0].samples = 20;
        for text in [
            "",
            "NaN",
            "+1.000000",
            "0.00",
            "1.000000%",
            "01.000000",
            "1e3.000000",
        ] {
            study.highlights[1].median_7d_pct = text.into();
            assert!(!study.valid());
        }
        study.highlights.pop();
        assert!(!study.valid());
        study.highlights.clear();
        study.instruments[1] = "BTC".into();
        assert!(!study.valid());
    }
}
