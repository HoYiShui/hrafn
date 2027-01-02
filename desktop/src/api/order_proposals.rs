use super::*;
use serde::{Serialize, de::Deserializer};
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Decision {
    Approve,
    Reject,
    Defer,
}

impl Decision {
    fn receipt_state(self) -> &'static str {
        match self {
            Self::Approve => "approved",
            Self::Reject => "rejected",
            Self::Defer => "deferred",
        }
    }
}

pub(super) fn read_order_view_ref<'de, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<Uuid>, D::Error> {
    let value = serde_json::Value::deserialize(input)?;
    Ok(Uuid::deserialize(value).ok().filter(|id| !id.is_nil()))
}

#[derive(Deserialize)]
pub(crate) struct View {
    pub view_ref: Uuid,
    pub proposal_ref: Uuid,
    pub revision: u64,
    pub current: bool,
    pub text: String,
    pub items: Vec<Item>,
    #[serde(default)]
    actionable_item_refs: Vec<Uuid>,
    #[serde(default)]
    revocable_item_refs: Vec<Uuid>,
    #[serde(default)]
    pub decision_receipts: Vec<Receipt>,
}

#[derive(Deserialize)]
pub(crate) struct Item {
    pub item_ref: Uuid,
    pub status: String,
    kind: String,
    pub intent: Intent,
    pub execution: Option<Execution>,
}

#[derive(Deserialize)]
pub(crate) struct Execution {
    pub network: String,
    pub state: String,
    #[serde(default)]
    pub orders: Vec<OrderEvidence>,
}

#[derive(Deserialize)]
pub(crate) struct OrderEvidence {
    pub role: String,
    pub status: String,
    pub verified_fill_quantity: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub(crate) enum Intent {
    Place {
        market: String,
        side: String,
        position_effect: String,
    },
    Cancel {
        order_ref: Uuid,
    },
}

#[derive(Deserialize)]
pub(crate) struct Receipt {
    pub state: String,
    pub text: String,
    pub decision_ref: Option<Uuid>,
    proposal_ref: Option<Uuid>,
    view_ref: Option<Uuid>,
    #[serde(default)]
    pub item_refs: Vec<Uuid>,
}

impl Receipt {
    fn matches_view(&self, view: &View) -> bool {
        self.decision_ref.is_some_and(|id| !id.is_nil())
            && matches!(self.state.as_str(), "approved" | "rejected" | "deferred")
            && self.view_ref == Some(view.view_ref)
            && self.proposal_ref == Some(view.proposal_ref)
            && !self.item_refs.is_empty()
            && self.item_refs.iter().all(|id| view.item(*id).is_some())
    }
}

impl View {
    fn valid(&self, view_ref: Uuid) -> bool {
        self.view_ref == view_ref
            && !self.proposal_ref.is_nil()
            && self.revision > 0
            && !self.text.trim().is_empty()
            && (1..=8).contains(&self.items.len())
            && self
                .items
                .iter()
                .all(|item| item.kind == "order" && !item.item_ref.is_nil())
            && self
                .items
                .iter()
                .map(|item| item.item_ref)
                .collect::<HashSet<_>>()
                .len()
                == self.items.len()
    }

    pub fn item(&self, id: Uuid) -> Option<&Item> {
        self.items.iter().find(|item| item.item_ref == id)
    }

    pub fn can_select(&self, item: &Item, decision: Decision) -> bool {
        self.current
            && match item.status.as_str() {
                "approved" => {
                    decision == Decision::Reject
                        && self.revocable_item_refs.contains(&item.item_ref)
                }
                "proposed" | "deferred" => {
                    self.actionable_item_refs.contains(&item.item_ref)
                        && (item.status != "deferred" || decision != Decision::Defer)
                }
                _ => false,
            }
    }
}

impl Client {
    #[cfg(test)]
    pub(crate) fn order_client_for_tests(port: u16) -> Self {
        let agent = ureq::Agent::new_with_config(
            ureq::Agent::config_builder()
                .proxy(None)
                .max_redirects(0)
                .http_status_as_error(false)
                .timeout_global(Some(Duration::from_secs(3)))
                .build(),
        );
        Self {
            personal: false,
            personal_conversations: false,
            agent,
            base: format!("http://127.0.0.1:{port}"),
            port,
            authorization: HeaderValue::from_static("Bearer synthetic"),
        }
    }

    pub(crate) fn get_order_proposal_view(
        &self,
        session: Uuid,
        view_ref: Uuid,
    ) -> Result<View, String> {
        let mut view: View = read_json(
            self.get(&format!("/v1/sessions/{session}/views/{view_ref}"))?,
            StatusCode::OK,
        )?;
        if !view.valid(view_ref) {
            return Err("无法校验原订单展示".into());
        }
        let mut receipts = std::mem::take(&mut view.decision_receipts);
        receipts.retain(|receipt| receipt.matches_view(&view));
        view.decision_receipts = receipts;
        Ok(view)
    }

    pub(crate) fn record_order_confirmation(
        &self,
        session: Uuid,
        proposal: Uuid,
        view: Uuid,
        item: Uuid,
        decision: Decision,
        request: Uuid,
    ) -> Result<Receipt, String> {
        let command = serde_json::json!({"kind":"record_order_confirmation", "args": {
            "view_ref":view, "item_refs":[item], "decision": decision
        }});
        let response = self
            .agent
            .post(format!("{}/v1/sessions/{session}", self.base))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .header("Idempotency-Key", request.to_string())
            .send(command.to_string().as_bytes())
            .map_err(request_error)?;
        #[derive(Deserialize)]
        struct Outcome {
            session_ref: Uuid,
            reason: Option<String>,
            #[serde(flatten)]
            receipt: Receipt,
        }
        let status = response.status();
        if !matches!(status, StatusCode::OK | StatusCode::BAD_REQUEST) {
            return Err(status_error(status));
        }
        let out: Outcome = read_json(response, status)?;
        let receipt = out.receipt;
        if out.session_ref != session
            || (status == StatusCode::BAD_REQUEST
                && (receipt.state != "refused"
                    || out.reason.as_deref() != Some("invalid_selection")))
            || (receipt.state != "refused"
                && (receipt.state != decision.receipt_state()
                    || !receipt.decision_ref.is_some_and(|id| !id.is_nil())
                    || receipt.view_ref != Some(view)
                    || receipt.proposal_ref != Some(proposal)
                    || receipt.item_refs != [item]))
        {
            return Err("无法校验 Core 返回的选择回执".into());
        }
        Ok(receipt)
    }
}
