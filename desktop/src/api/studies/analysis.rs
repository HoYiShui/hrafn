use super::*;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Phase {
    Queued,
    Generating,
    Running,
    Completed,
    Cancelled,
    Failed,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub(crate) struct Analysis {
    pub run_ref: Uuid,
    pub revision: u64,
    pub previous_run_ref: Option<Uuid>,
    pub question: String,
    pub status: Phase,
    pub code: Option<String>,
    pub result: Option<serde_json::Value>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
struct ResponseBody {
    study: Option<Study>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    analysis: Option<Analysis>,
}

#[derive(Serialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub(crate) enum Command {
    Start {
        run_ref: Uuid,
        question: String,
        expected_run_ref: Option<Uuid>,
    },
    Cancel {
        run_ref: Uuid,
    },
}

impl ResponseBody {
    fn into_analysis(
        self,
        revision: u64,
        command: Option<&Command>,
    ) -> Result<Option<Analysis>, Failure> {
        if let Some(run) = &self.analysis {
            if run.revision != revision {
                return Err(Failure::Conflict);
            }
            if let Some(Command::Start { run_ref, .. } | Command::Cancel { run_ref }) = command
                && run.run_ref != *run_ref
            {
                return Err(Failure::Conflict);
            }
        }
        Ok(self.analysis)
    }
}

#[derive(Serialize)]
pub(crate) struct PersonalSource {
    pub personal_ref: Uuid,
    pub source_ref: String,
    pub expected_run_ref: Option<Uuid>,
}

impl Client {
    pub(crate) fn request_study_analysis(
        &self,
        session: Uuid,
        task: Uuid,
        revision: u64,
        command: Option<Command>,
        personal: Option<PersonalSource>,
        history: Option<Uuid>,
    ) -> Result<(Option<Study>, Option<Analysis>), Failure> {
        let path = format!("/v1/sessions/{session}/studies/{task}/analysis");
        let response = if let Some(change) = &command {
            let mut body = serde_json::to_value(change).map_err(|_| Failure::Unavailable)?;
            if let Some(source) = &personal {
                body["personal"] = serde_json::json!(source);
            }
            body["revision"] = serde_json::json!(revision);
            self.agent
                .post(format!("{}{path}", self.base))
                .header(header::AUTHORIZATION, self.authorization.clone())
                .header(header::CONTENT_TYPE, "application/json")
                .send(body.to_string())
                .map_err(|_| Failure::Unavailable)?
        } else {
            let mut query = format!("{path}?revision={revision}");
            if let Some(id) = history {
                query.push_str(&format!("&run_ref={id}"));
            }
            if let Some(source) = &personal {
                query.push_str(&format!(
                    "&personal_ref={}&source_ref={}",
                    source.personal_ref, source.source_ref
                ));
            }
            self.get(&query).map_err(|_| Failure::Unavailable)?
        };
        let mut body: ResponseBody = read(response)?;
        let study = body.study.take();
        if personal.is_some()
            && command.is_none()
            && !study
                .as_ref()
                .is_some_and(|s| s.valid() && s.task_ref == task && s.revision == revision)
        {
            return Err(Failure::Denied);
        }
        if history.is_some_and(|id| body.analysis.as_ref().map(|r| r.run_ref) != Some(id))
            || (command.is_some() && body.analysis.is_none())
        {
            return Err(Failure::Conflict);
        }
        Ok((study, body.into_analysis(revision, command.as_ref())?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binds_analysis_to_revision_and_write_acknowledgement() {
        let id = Uuid::new_v4();
        let response = || {
            serde_json::from_value::<ResponseBody>(serde_json::json!({"analysis":{
                "revision":2,"run_ref":id,"question":"样本数？","status":"generating",
                "code":null,"result":null,"error":null
            }}))
            .unwrap()
        };
        assert!(response().into_analysis(2, None).is_ok());
        assert!(matches!(
            response().into_analysis(3, None),
            Err(Failure::Conflict)
        ));
        let other = Command::Cancel {
            run_ref: Uuid::new_v4(),
        };
        assert!(matches!(
            response().into_analysis(2, Some(&other)),
            Err(Failure::Conflict)
        ));
        assert!(serde_json::from_str::<ResponseBody>("{}").is_err());
        assert!(
            serde_json::from_str::<ResponseBody>(r#"{"analysis":null}"#)
                .unwrap()
                .analysis
                .is_none()
        );
    }
}
