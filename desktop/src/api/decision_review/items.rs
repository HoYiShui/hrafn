use super::{
    Deserialize, Execution, OrderPlan, OrderRefs, PositionBasis, Query, Uuid, retain_distinct,
};

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct OrderItemReview {
    pub refs: ItemRefs,
    pub view_revision: u64,
    pub episode_ref: Option<Uuid>,
    pub mode: String,
    pub plan: OrderPlan,
    pub position_basis: Option<PositionBasis>,
    pub decision_state: String,
    pub account_access: Option<String>,
    pub decisions: Vec<ItemDecision>,
    pub submission: ItemSubmission,
    pub execution_state: String,
    pub target_base_quantity: Option<String>,
    pub visible_base_quantity: Option<String>,
    pub quantity_delta: Option<String>,
    pub actual_base_quantity: Option<String>,
    pub actual_quantity_delta: Option<String>,
    pub executions: Vec<Execution>,
    pub terminal_order: Option<TerminalOrder>,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
pub(crate) struct ItemRefs {
    pub proposal_ref: Uuid,
    pub view_ref: Uuid,
    pub item_ref: Uuid,
    pub source_event_ref: Option<Uuid>,
    pub approval_decision_ref: Option<Uuid>,
    pub replacement_view_ref: Option<Uuid>,
}

impl ItemRefs {
    pub(crate) fn group_key(self) -> (Uuid, Uuid) {
        (self.proposal_ref, self.view_ref)
    }

    pub(crate) fn item_key(self) -> (Uuid, Uuid, Uuid) {
        (self.proposal_ref, self.view_ref, self.item_ref)
    }

    pub(crate) fn approval(self) -> Option<OrderRefs> {
        Some(OrderRefs {
            view_ref: self.view_ref,
            item_ref: self.item_ref,
            decision_ref: self.approval_decision_ref?,
        })
    }
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct ItemDecision {
    pub refs: DecisionRefs,
    pub action: String,
    pub at_ms: i64,
    pub known_at_ms: i64,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct DecisionRefs {
    pub proposal_ref: Uuid,
    pub view_ref: Uuid,
    pub item_ref: Uuid,
    pub decision_ref: Uuid,
    pub event_ref: Option<Uuid>,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct ItemSubmission {
    pub state: String,
    pub refs: SubmissionRefs,
    pub sent_at_ms: Option<i64>,
    pub submitted_base_quantity: Option<String>,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct SubmissionRefs {
    pub job_ref: Option<Uuid>,
    pub attempt_ref: Option<Uuid>,
    pub calculation_ref: Option<Uuid>,
    pub receipt_ref: Option<Uuid>,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct TerminalOrder {
    pub status: String,
    pub refs: TerminalRefs,
    pub observed_at_ms: i64,
    pub known_at_ms: i64,
    pub reported_filled_base_quantity: String,
    pub fills_match_report: bool,
}

#[derive(Deserialize, PartialEq, Eq)]
pub(crate) struct TerminalRefs {
    pub record_ref: Uuid,
    pub order_ref: Uuid,
    pub attempt_ref: Uuid,
}

impl OrderItemReview {
    pub(super) fn matches(&self, query: Query) -> bool {
        let refs = self.refs;
        let approval = refs.approval();
        let approval_at = self
            .decisions
            .iter()
            .find(|row| {
                row.action == "approve"
                    && Some(row.refs.decision_ref) == refs.approval_decision_ref
                    && row.refs.view_ref == refs.view_ref
            })
            .map(|row| row.at_ms);
        // A filtered review may carry a sibling without an episode from the same view.
        query
            .episode
            .is_none_or(|id| self.episode_ref.is_none_or(|episode| episode == id))
            && self.decisions.iter().all(|row| {
                row.refs.proposal_ref == refs.proposal_ref
                    && row.refs.item_ref == refs.item_ref
                    && row.at_ms <= row.known_at_ms
                    && row.known_at_ms <= query.cutoff
            })
            && (approval.is_none() || approval_at.is_some())
            && self.position_basis.as_ref().is_none_or(|basis| {
                basis.observed_at_ms <= basis.known_at_ms && basis.known_at_ms <= query.cutoff
            })
            && self.submission.sent_at_ms.is_none_or(|sent| {
                approval_at.is_some_and(|approved| approved <= sent) && sent <= query.cutoff
            })
            && self.executions.iter().all(|fill| {
                Some(fill.refs.order) == approval
                    && approval_at.is_some_and(|approved| approved <= fill.at_ms)
                    && fill.at_ms <= fill.known_at_ms
                    && fill.known_at_ms <= query.cutoff
            })
            && self.terminal_order.as_ref().is_none_or(|report| {
                self.submission.refs.attempt_ref == Some(report.refs.attempt_ref)
                    && self
                        .submission
                        .sent_at_ms
                        .is_some_and(|sent| sent <= report.observed_at_ms)
                    && report.observed_at_ms <= report.known_at_ms
                    && report.known_at_ms <= query.cutoff
            })
    }

    pub(super) fn normalize(&mut self) -> bool {
        retain_distinct(&mut self.decisions, |row| row.refs.decision_ref)
            && retain_distinct(&mut self.executions, |fill| fill.refs.fill_ref)
    }
}
