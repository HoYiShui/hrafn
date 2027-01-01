//! The host owns a serial instance. No thread or callback escapes a call.
use crate::annotation::Annotation;
use crate::chart::{Chart, Command, Input};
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
}
impl Client {
    pub fn event(&mut self, bytes: &[u8]) -> Result<Value, &'static str> {
        let input: Input = serde_json::from_slice(bytes).map_err(|_| "invalid_event")?;
        let edit = self.chart.update(input)?;
        let selection = self.chart.selection();
        let price = match selection {
            Some(Annotation::Horizontal { price, .. }) => Some(price),
            _ => None,
        };
        Ok(
            json!({"frame":self.chart.version,"price":price,"selection":selection,"dragging":self.chart.is_dragging(),"edited":edit.is_some(),"edit":edit}),
        )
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
    let result = std::panic::catch_unwind(|| {
        let bytes = unsafe { CStr::from_ptr(json) }.to_bytes();
        unsafe { &mut *client }.event(bytes)
    })
    .unwrap_or(Err("internal_error"))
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
