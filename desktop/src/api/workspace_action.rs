use super::{Interval, is_timestamp_ms};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum WorkspaceAction {
    SetChartInstrument {
        instrument: super::Instrument,
    },
    SetChartInterval {
        #[serde(deserialize_with = "read_interval")]
        interval: Interval,
    },
    OpenWatch(WatchTarget),
    OpenPlan(PlanTarget),
    OpenDecisionReview(ReviewTarget),
    OpenResearchReport(ResearchTarget),
    OpenBrowserPage(ResearchTarget),
    OpenWorkspace {
        tab: WorkspaceTab,
    },
    SetChartViewport {
        start_ms: i64,
        end_ms: i64,
    },
    SetIndicator {
        indicator: WorkspaceIndicator,
        enabled: bool,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct WatchTarget {
    pub watch_ref: uuid::Uuid,
    pub expected_revision: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct PlanTarget {
    pub view_ref: uuid::Uuid,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReviewTarget {
    pub episode_ref: uuid::Uuid,
    pub as_of_ms: i64,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct ResearchTarget {
    pub source_input_ref: uuid::Uuid,
    pub seq: i64,
    pub tool_call_ref: uuid::Uuid,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkspaceTab {
    Chart,
    Research,
    Watch,
    Plans,
    Review,
    Accounts,
    Outputs,
    Agents,
    SideChat,
    Browser,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorkspaceIndicator {
    Ema,
    Volume,
}

pub(super) fn read_workspace_epoch<'de, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<String>, D::Error> {
    Ok(Value::deserialize(input)?
        .as_str()
        .filter(|epoch| !epoch.is_empty())
        .map(str::to_owned))
}

pub(super) fn read_workspace_action<'de, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<WorkspaceAction>, D::Error> {
    // A future or malformed action must not drop the reply that carries it.
    Ok(serde_json::from_value(Value::deserialize(input)?)
        .ok()
        .filter(|action| match *action {
            WorkspaceAction::SetChartViewport { start_ms, end_ms } => {
                is_timestamp_ms(start_ms) && is_timestamp_ms(end_ms) && start_ms < end_ms
            }
            WorkspaceAction::OpenWatch(target) => {
                !target.watch_ref.is_nil() && target.expected_revision > 0
            }
            WorkspaceAction::OpenPlan(target) => !target.view_ref.is_nil(),
            WorkspaceAction::OpenDecisionReview(target) => {
                !target.episode_ref.is_nil() && is_timestamp_ms(target.as_of_ms)
            }
            WorkspaceAction::OpenResearchReport(target)
            | WorkspaceAction::OpenBrowserPage(target) => {
                target.seq > 0
                    && target.seq < i64::MAX
                    && !target.source_input_ref.is_nil()
                    && !target.tool_call_ref.is_nil()
            }
            _ => true,
        }))
}

fn read_interval<'de, D: Deserializer<'de>>(input: D) -> Result<Interval, D::Error> {
    let label = String::deserialize(input)?;
    Interval::from_label(&label)
        .ok_or_else(|| serde::de::Error::custom("unsupported chart interval"))
}
