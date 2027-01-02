use uuid::Uuid;

/// One instance per panel. Scope includes the source and its access generation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ResourceRead<S> {
    pub scope: S,
    pub request: Uuid,
}

impl<S: PartialEq> ResourceRead<S> {
    pub fn is_current(&self, scope: Option<S>, pending: Option<Uuid>) -> bool {
        pending == Some(self.request) && scope.as_ref() == Some(&self.scope)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReferenceRead {
    MissingSource,
    LoadEarlier,
    Located,
    Inaccessible,
}

pub fn get_reference_in_history<'a, M: 'a>(
    mut messages: impl Iterator<Item = &'a M> + Clone,
    links_target: impl Fn(&M) -> bool,
    is_target: impl Fn(&M) -> bool,
    readable: impl Fn(&M) -> bool,
) -> ReferenceRead {
    if !messages.clone().any(links_target) {
        return ReferenceRead::MissingSource;
    }
    match messages.find(|m| is_target(m)) {
        None => ReferenceRead::LoadEarlier,
        Some(m) if readable(m) => ReferenceRead::Located,
        Some(_) => ReferenceRead::Inaccessible,
    }
}

#[derive(Clone, Copy, Debug, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Queued,
    Generating,
    Running,
    Completed,
    Cancelled,
    Failed,
}

impl Phase {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Queued | Self::Generating | Self::Running)
    }
}

pub struct PendingStart {
    pub run_ref: Uuid,
    previous: Option<Uuid>,
    question: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum AnalysisResult {
    Found,
    Changed,
    Unconfirmed,
}

impl PendingStart {
    /// A transport error may have committed. Reuse identity only for the same input and base.
    pub fn start(
        pending: &mut Option<Self>,
        previous: Option<Uuid>,
        question: &str,
        proposed: Uuid,
    ) -> Uuid {
        if let Some(p) = pending
            && p.previous == previous
            && p.question == question
        {
            return p.run_ref;
        }
        *pending = Some(Self {
            run_ref: proposed,
            previous,
            question: question.into(),
        });
        proposed
    }

    pub fn reconcile(pending: &mut Option<Self>, latest: Option<Uuid>) -> Option<AnalysisResult> {
        let p = pending.as_ref()?;
        let result = if latest == Some(p.run_ref) {
            AnalysisResult::Found
        } else if latest != p.previous {
            AnalysisResult::Changed
        } else {
            return Some(AnalysisResult::Unconfirmed);
        };
        *pending = None;
        Some(result)
    }
}
