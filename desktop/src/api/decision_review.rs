use super::{Client, StatusCode, Uuid, read_json};
use serde::Deserialize;

#[derive(Clone, Copy)]
pub(crate) struct Query {
    pub cutoff: i64,
    pub episode: Option<Uuid>,
}

#[derive(Deserialize)]
pub(crate) struct Snapshot {
    session_ref: Uuid,
    as_of_ms: i64,
    pub episodes: Vec<Episode>,
    pub timeline: Vec<Entry>,
}

#[derive(Deserialize)]
pub(crate) struct Episode {
    pub episode_ref: Uuid,
    pub started_at_ms: i64,
    pub known_at_ms: i64,
    pub finished_at_ms: Option<i64>,
    pub system_version: Option<Version>,
}

#[derive(Deserialize)]
pub(crate) struct Version {
    pub revision: u64,
}

#[derive(Deserialize)]
pub(crate) struct Entry {
    pub kind: String,
    pub at_ms: i64,
    pub known_at_ms: i64,
    pub episode_ref: Option<Uuid>,
    pub text: String,
    pub refs: References,
    pub role: Option<String>,
    pub seq: Option<i64>,
    pub revision: Option<u64>,
    pub plan: Option<Plan>,
    pub market: Option<String>,
    pub limit_price: Option<String>,
    pub fee: Option<String>,
    pub fee_asset: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct References {
    pub event_ref: Option<Uuid>,
    pub item_ref: Option<Uuid>,
    pub view_ref: Option<Uuid>,
}

#[derive(Deserialize)]
pub(crate) struct Plan {
    pub market: String,
    pub method: Method,
}

#[derive(Deserialize)]
pub(crate) struct Method {
    pub kind: String,
    pub price: Option<String>,
}

impl Snapshot {
    fn matches(&self, session: Uuid, query: Query) -> bool {
        self.session_ref == session
            && self.as_of_ms == query.cutoff
            && (query.episode.is_none() || self.episodes.len() == 1)
            && self.episodes.iter().all(|e| {
                query.episode.is_none_or(|id| id == e.episode_ref)
                    && e.started_at_ms <= e.known_at_ms
                    && e.known_at_ms <= query.cutoff
                    && e.finished_at_ms.is_none_or(|t| t <= query.cutoff)
            })
            && self.timeline.iter().all(|e| {
                e.at_ms <= e.known_at_ms
                    && e.known_at_ms <= query.cutoff
                    && e.episode_ref
                        .is_none_or(|id| self.episodes.iter().any(|r| r.episode_ref == id))
            })
    }
}

impl Client {
    pub(crate) fn get_decision_review(
        &self,
        session: Uuid,
        query: Query,
    ) -> Result<Snapshot, String> {
        let mut path = format!("/v1/sessions/{session}/review?as_of_ms={}", query.cutoff);
        if let Some(id) = query.episode {
            path.push_str(&format!("&episode_ref={id}"));
        }
        let page: Snapshot = read_json(self.get(&path)?, StatusCode::OK)?;
        if !page.matches(session, query) {
            return Err("Invalid decision review".into());
        }
        Ok(page)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rejects_late_evidence_wrong_session_cutoff_and_episode() {
        let session = Uuid::new_v4();
        let query = Query {
            cutoff: 30,
            episode: None,
        };
        let mut page: Snapshot = serde_json::from_value(json!({
            "session_ref": session, "as_of_ms": 30, "episodes": [],
            "timeline": [{"kind":"basis", "at_ms": 10, "known_at_ms":31, "refs":{}, "text":"late"}]
        }))
        .unwrap();
        assert!(!page.matches(session, query));
        page.timeline[0].known_at_ms = 30;
        assert!(page.matches(session, query));
        assert!(!page.matches(Uuid::new_v4(), query));
        assert!(!page.matches(
            session,
            Query {
                cutoff: 31,
                ..query
            }
        ));
        assert!(!page.matches(
            session,
            Query {
                episode: Some(Uuid::new_v4()),
                ..query
            }
        ));
    }
}
