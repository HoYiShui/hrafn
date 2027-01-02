use super::{Client, StatusCode, Uuid, read_json};
use serde::Deserialize;
use std::collections::HashMap;

mod items;
pub(crate) use items::{ItemRefs, OrderItemReview};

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
    pub order_reviews: Option<Vec<OrderReview>>,
    pub order_item_reviews: Option<Vec<OrderItemReview>>,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct OrderReview {
    session_ref: Uuid,
    pub refs: OrderRefs,
    pub view_revision: u64,
    pub approved_at_ms: i64,
    pub plan: OrderPlan,
    pub known_at_approval: Vec<ApprovalEvidence>,
    pub position_basis: Option<PositionBasis>,
    pub mode: String,
    pub target_base_quantity: Option<String>,
    pub visible_base_quantity: Option<String>,
    pub quantity_delta: Option<String>,
    pub execution_comparison: Option<ExecutionComparison>,
    pub executions: Vec<Execution>,
    pub cancellation: Option<Cancellation>,
    pub unknown: Vec<String>,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct ExecutionComparison {
    pub planned_limit: Option<String>,
    pub visible_average: Option<String>,
    pub adverse_delta: Option<String>,
    pub unfilled_base_quantity: Option<String>,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq, Hash)]
pub(crate) struct OrderRefs {
    view_ref: Uuid,
    item_ref: Uuid,
    decision_ref: Uuid,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct OrderPlan {
    pub market: String,
    pub side: String,
    pub position_effect: String,
    pub account_impact: String,
    pub decision_plan: Option<DecisionPlan>,
    pub system_version_ref: Option<Uuid>,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct DecisionPlan {
    pub objective: String,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct ApprovalEvidence {
    pub kind: String,
    pub at_ms: i64,
    pub known_at_ms: i64,
    pub text: String,
    pub original: Option<String>,
    pub relation: Option<String>,
    pub verification: Option<String>,
    pub revision: Option<u64>,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct PositionBasis {
    pub record_ref: Option<Uuid>,
    pub revision: Option<u64>,
    pub observed_at_ms: i64,
    pub known_at_ms: i64,
    pub positions: Vec<Position>,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct Position {
    pub side: String,
    pub quantity: String,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct Execution {
    pub refs: ExecutionRefs,
    pub episode_ref: Option<Uuid>,
    pub source: Option<String>,
    pub at_ms: i64,
    pub known_at_ms: i64,
    pub price: String,
    pub quantity: String,
    pub visible_base_quantity: Option<String>,
    pub quantity_delta: Option<String>,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct ExecutionRefs {
    pub fill_ref: Uuid,
    pub record_ref: Option<Uuid>,
    pub attempt_ref: Option<Uuid>,
    pub order_ref: Option<Uuid>,
    pub attribution_record_ref: Option<Uuid>,
    #[serde(flatten)]
    order: OrderRefs,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct Cancellation {
    pub observed_at_ms: i64,
    pub known_at_ms: i64,
    pub submitted_base_quantity: String,
    pub reported_filled_base_quantity: String,
    pub cancelled_base_quantity: String,
    pub fills_match_report: bool,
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
    pub discussion: Option<serde_json::Value>,
    pub chart_viewport: Option<ChartViewport>,
    pub action: Option<String>,
    pub outcome: Option<String>,
    pub plan: Option<Plan>,
    pub market: Option<String>,
    pub limit_price: Option<String>,
    pub fee: Option<String>,
    pub fee_asset: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct ChartViewport {
    pub visible_from_ms: i64,
    pub visible_to_ms: i64,
}

#[derive(Deserialize)]
pub(crate) struct References {
    pub event_ref: Option<Uuid>,
    pub item_ref: Option<Uuid>,
    pub view_ref: Option<Uuid>,
    pub source_event_ref: Option<Uuid>,
    pub chart_source_ref: Option<Uuid>,
    pub decision_ref: Option<Uuid>,
    pub fill_ref: Option<Uuid>,
    pub version_ref: Option<Uuid>,
}

#[derive(Deserialize)]
pub(crate) struct Plan {
    pub market: String,
    pub method: Method,
    pub system_version_ref: Option<Uuid>,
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
            && self
                .order_reviews
                .iter()
                .flatten()
                .all(|order| order.matches(session, query))
            && self
                .order_item_reviews
                .iter()
                .flatten()
                .all(|item| item.matches(query))
    }

    fn normalize_orders(&mut self) -> bool {
        self.order_reviews.as_mut().is_none_or(|orders| {
            orders
                .iter_mut()
                .all(|order| retain_distinct(&mut order.executions, |fill| fill.refs.fill_ref))
                && retain_distinct(orders, |order| order.refs)
        }) && self.order_item_reviews.as_mut().is_none_or(|items| {
            items.iter_mut().all(OrderItemReview::normalize)
                && retain_distinct(items, |item| item.refs.item_key())
        })
    }
}

impl OrderReview {
    fn matches(&self, session: Uuid, query: Query) -> bool {
        self.session_ref == session
            && self.approved_at_ms <= query.cutoff
            && self
                .known_at_approval
                .iter()
                .all(|row| row.at_ms <= row.known_at_ms && row.known_at_ms <= self.approved_at_ms)
            && self.position_basis.as_ref().is_none_or(|basis| {
                basis.observed_at_ms <= basis.known_at_ms
                    && basis.known_at_ms <= self.approved_at_ms
            })
            && self.executions.iter().all(|fill| {
                fill.refs.order == self.refs
                    && self.approved_at_ms <= fill.at_ms
                    && fill.at_ms <= fill.known_at_ms
                    && fill.known_at_ms <= query.cutoff
            })
            && query.episode.is_none_or(|id| {
                self.executions
                    .iter()
                    .any(|fill| fill.episode_ref == Some(id))
            })
            && self.cancellation.as_ref().is_none_or(|report| {
                self.approved_at_ms <= report.observed_at_ms
                    && report.observed_at_ms <= report.known_at_ms
                    && report.known_at_ms <= query.cutoff
            })
    }
}

// The cumulative quantities belong to Core's evidence. Repeated deliveries
// never add a second row, and conflicting evidence cannot pick a winning total.
fn retain_distinct<T: Eq, K: Eq + std::hash::Hash>(
    rows: &mut Vec<T>,
    key: impl Fn(&T) -> K,
) -> bool {
    let mut seen = HashMap::new();
    for row in std::mem::take(rows) {
        let index = *seen.entry(key(&row)).or_insert(rows.len());
        if index == rows.len() {
            rows.push(row);
        } else if rows[index] != row {
            return false;
        }
    }
    true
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
        let mut page: Snapshot = read_json(self.get(&path)?, StatusCode::OK)?;
        if !page.matches(session, query) || !page.normalize_orders() {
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
    fn order_evidence_keeps_legacy_fields_optional_and_rejects_future_or_conflicting_rows() {
        let session = Uuid::new_v4();
        let refs = json!({"view_ref": Uuid::new_v4(), "item_ref": Uuid::new_v4(), "decision_ref": Uuid::new_v4()});
        let mut fill_refs = refs.clone();
        fill_refs["fill_ref"] = json!(Uuid::new_v4());
        let fill =
            json!({"refs":fill_refs, "at_ms":15, "known_at_ms":20, "price":"4", "quantity":"0.2"});
        let order = json!({
            "session_ref":session, "refs":refs, "view_revision":1, "approved_at_ms":12,
            "plan":{"market":"SOL", "side":"buy", "position_effect":"reduce", "account_impact":"减仓"},
            "known_at_approval":[], "mode":"simulated", "executions":[fill.clone(), fill], "unknown":[]
        });
        let snapshot = json!({"session_ref":session, "as_of_ms":30, "episodes":[], "timeline":[],
            "order_reviews":[order.clone(), order]});
        let query = Query {
            cutoff: 30,
            episode: None,
        };
        let mut page: Snapshot = serde_json::from_value(snapshot.clone()).unwrap();
        assert!(page.matches(session, query));
        assert!(page.normalize_orders());
        let orders = page.order_reviews.as_ref().unwrap();
        assert_eq!(orders.len(), 1);
        assert_eq!(orders[0].executions.len(), 1);
        assert!(orders[0].executions[0].visible_base_quantity.is_none());
        assert!(orders[0].cancellation.is_none());

        let mut conflict = snapshot;
        conflict["order_reviews"][0]["executions"][1]["quantity"] = json!("0.3");
        let mut page: Snapshot = serde_json::from_value(conflict.clone()).unwrap();
        assert!(!page.normalize_orders());
        conflict["order_reviews"][0]["cancellation"] = json!({
            "observed_at_ms":28, "known_at_ms":31, "submitted_base_quantity":"1",
            "reported_filled_base_quantity":"0.2", "cancelled_base_quantity":"0.8", "fills_match_report":true
        });
        let page: Snapshot = serde_json::from_value(conflict).unwrap();
        assert!(!page.matches(session, query));
    }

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
