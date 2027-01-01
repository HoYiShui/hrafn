//! The host owns a serial instance. No thread or callback escapes a call.
mod workspace;
use crate::annotation::Annotation;
use crate::chart::{Chart, Command, Input};
use crate::conversation::progress::ProgressStore;
use crate::workspace::{Access, Effect, Runtime};
use serde_json::{Value, json};
use std::ffi::{CStr, CString, c_char};
use std::ptr;

#[repr(C)]
pub struct Frame {
    version: u64,
    count: usize,
    commands: *const Command,
}
#[derive(Default)]
pub struct Client {
    chart: Chart,
    progress: ProgressStore,
    workspace: Option<Runtime>,
    flight: Option<Effect>,
    epoch: u64,
}
impl Client {
    pub fn chart(&self) -> &Chart {
        &self.chart
    }
    pub fn event(&mut self, bytes: &[u8]) -> Result<Value, &'static str> {
        #[derive(serde::Deserialize)]
        struct Tag<'a> {
            r#type: &'a str,
            epoch: Option<u64>,
        }
        let tag: Tag = serde_json::from_slice(bytes).map_err(|_| "invalid_event")?;
        if tag.r#type.starts_with("workspace") {
            return self.dispatch_host(
                serde_json::from_slice(bytes).map_err(|_| "invalid_workspace_event")?,
            );
        }
        if tag.r#type == "progress" {
            let input: crate::conversation::progress::ProgressEventInput =
                serde_json::from_slice(bytes).map_err(|_| "invalid_event")?;
            if let Some(w) = &self.workspace {
                if w.scope().session_ref != input.session_ref
                    || w.view().access != Access::Authorized
                    || tag.epoch != Some(self.epoch)
                {
                    return Err("unauthorized");
                }
            } else if self.epoch != 0 {
                // Opening a different workspace failed. A late response cannot become standalone.
                return Err("unauthorized");
            }
            return self.progress.apply_result(input);
        }
        let input: Input = serde_json::from_slice(bytes).map_err(|_| "invalid_event")?;
        let market = matches!(input, Input::Candles { .. });
        if self.workspace.is_some() && matches!(input, Input::Marks { .. } | Input::Line { .. }) {
            return Err("use_workspace");
        }
        let edit = self.chart.update(input)?;
        let mut output = if self.workspace.is_some() {
            if let Some(e) = &edit {
                match self.persist_edit(e) {
                    Ok(v) => v,
                    Err(reason) => {
                        self.chart.clear_marks();
                        self.projection(None, Some(reason))?
                    }
                }
            } else if market {
                self.projection(None, None)?
            } else {
                json!({})
            }
        } else {
            json!({})
        };
        let selection = self.chart.selection();
        let price = match selection {
            Some(Annotation::Horizontal { price, .. }) => Some(price),
            _ => None,
        };
        let state = json!({"frame":self.chart.version,"layout":self.chart.layout,"stale":self.chart.series.stale,"missing":self.chart.series.missing,"selected_id":self.chart.selected_id(),"price":price,"selection":selection,"dragging":self.chart.is_dragging(),"edited":edit.is_some(),"edit":edit});
        output
            .as_object_mut()
            .unwrap()
            .extend(state.as_object().unwrap().clone());
        Ok(output)
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn hrafn_create() -> *mut Client {
    Box::into_raw(Box::<Client>::default())
}
/// # Safety
/// One live, exclusively borrowed instance and a nul-terminated input for this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn hrafn_event(client: *mut Client, json: *const c_char) -> *mut c_char {
    if client.is_null() || json.is_null() {
        return ptr::null_mut();
    }
    // Discard the entire instance on unwind. Never resume a partially applied event.
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let bytes = unsafe { CStr::from_ptr(json) }.to_bytes();
        unsafe { &mut *client }.event(bytes)
    }))
    .unwrap_or_else(|_| {
        unsafe { *client = Client::default() };
        Err("reopen_client")
    })
    .unwrap_or_else(|error| json!({"error":error}));
    CString::new(result.to_string()).map_or(ptr::null_mut(), CString::into_raw)
}
/// # Safety
/// Only free an owned event response once. Null is allowed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn hrafn_free_string(result: *mut c_char) {
    if !result.is_null() {
        drop(unsafe { CString::from_raw(result) })
    }
}
/// # Safety
/// Keep the instance alive and do not mutate it until the frame has been consumed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn hrafn_frame(client: *const Client) -> Frame {
    let Some(c) = (unsafe { client.as_ref() }) else {
        return Frame {
            version: 0,
            count: 0,
            commands: ptr::null(),
        };
    };
    Frame {
        version: c.chart.version,
        count: c.chart.commands.len(),
        commands: c.chart.commands.as_ptr(),
    }
}
/// # Safety
/// No outstanding frames or calls. Destroy a live instance exactly once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn hrafn_destroy(client: *mut Client) {
    if !client.is_null() {
        drop(unsafe { Box::from_raw(client) })
    }
}
