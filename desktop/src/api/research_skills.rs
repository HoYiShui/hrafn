use super::{Client, read_json, request_error, status_error};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ureq::http::{StatusCode, header};
use uuid::Uuid;

const PATH: &str = "/v1/research-skills";
const MAX_SAFE_VERSION: u64 = (1 << 53) - 1;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SkillDraft {
    action: SkillAction,
    pub skill: String,
    pub expected_version: u64,
    pub summary: String,
    pub instructions: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum SkillAction {
    Save,
}

impl SkillDraft {
    pub(crate) fn from_json(text: &str) -> Option<Self> {
        let draft: Self = serde_json::from_str(text).ok()?;
        (!draft.skill.is_empty()
            && !draft.skill.chars().any(|c| {
                matches!(c, '.' | '/' | '\\' | '\u{feff}') || c <= '\u{1f}' || c.is_whitespace()
            })
            && draft.expected_version < MAX_SAFE_VERSION
            && [&draft.summary, &draft.instructions].iter().all(|text| {
                !text.contains('\0')
                    && !text
                        .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
                        .is_empty()
            }))
        .then_some(draft)
    }

    pub(crate) fn request_id(&self, session: Uuid, event: Uuid) -> String {
        // The Core stores this ID with the version. Reopening the same source
        // after an interrupted response must replay the same confirmed write.
        let json = serde_json::to_vec(self).expect("serializable Skill draft");
        let hash = Sha256::digest(json);
        let digest = format!("{hash:x}");
        format!("desktop-skill:{session}:{event}:{}", &digest[..32])
    }
}

#[derive(Deserialize)]
pub(crate) struct SavedSkill {
    schema_version: u32,
    kind: String,
    skill: String,
    pub version: u64,
    enabled: bool,
    pub request_id: String,
}

#[derive(Deserialize)]
pub(crate) struct CurrentSkill {
    schema_version: u32,
    research_tool: String,
    skill: String,
    pub version: u64,
    pub instructions: String,
}

#[derive(Deserialize)]
struct ApiFailure {
    error: ErrorCode,
}

#[derive(Deserialize)]
struct ErrorCode {
    code: String,
}

pub(crate) enum SkillSaveError {
    VersionConflict,
    Rejected(String),
    Unconfirmed(String),
}

impl Client {
    pub(crate) fn apply_research_skill(
        &self,
        draft: &SkillDraft,
        request: &str,
    ) -> Result<SavedSkill, SkillSaveError> {
        use SkillSaveError::{Rejected, Unconfirmed, VersionConflict};

        let json = serde_json::to_vec(draft).expect("serializable Skill draft");
        let response = self
            .agent
            .post(format!("{}{PATH}", self.base))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .header("Idempotency-Key", request)
            .send(&json)
            .map_err(|error| Unconfirmed(request_error(error)))?;
        let status = response.status();
        match status {
            StatusCode::OK => {
                let receipt: SavedSkill = read_json(response, status).map_err(Unconfirmed)?;
                if receipt.schema_version != 1
                    || receipt.kind != "saved"
                    || receipt.skill != draft.skill
                    || receipt.version != draft.expected_version + 1
                    || !receipt.enabled
                    || receipt.request_id != request
                {
                    return Err(Unconfirmed("保存回执与确认内容不一致".into()));
                }
                Ok(receipt)
            }
            StatusCode::CONFLICT => match read_json::<ApiFailure>(response, status) {
                Ok(failure) if failure.error.code == "REVISION_CONFLICT" => Err(VersionConflict),
                Ok(failure) if failure.error.code == "IDEMPOTENCY_CONFLICT" => {
                    Err(Rejected("请求编号已用于另一项修改，请重新获取草稿".into()))
                }
                _ => Err(Unconfirmed(status_error(status))),
            },
            StatusCode::BAD_REQUEST => Err(Rejected("Core 拒绝了草稿，请重新获取草稿".into())),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => {
                Err(Rejected(status_error(status)))
            }
            _ => Err(Unconfirmed(status_error(status))),
        }
    }

    pub(crate) fn get_research_skill(&self, skill: &str) -> Result<Option<CurrentSkill>, String> {
        use std::fmt::Write;
        let mut path = format!("{PATH}?skill=");
        for byte in skill.bytes() {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'~') {
                path.push(char::from(byte));
            } else {
                write!(path, "%{byte:02X}").expect("write to string");
            }
        }
        let response = self.get(&path)?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let result: CurrentSkill = read_json(response, StatusCode::OK)?;
        if result.schema_version != 1
            || result.research_tool != "load_skill"
            || result.skill != skill
            || !(1..=MAX_SAFE_VERSION).contains(&result.version)
            || result.instructions.is_empty()
        {
            return Err("无法校验当前 Skill".into());
        }
        Ok(Some(result))
    }
}
