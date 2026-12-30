use crate::{Engine, Object};
use serde_json::Value;
use std::sync::Arc;

pub struct InputContext<'a> {
    pub engine: Arc<Engine>,
    pub namespace: Option<&'a str>,
    pub metadata: Option<&'a Value>,
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) type NativeInputInitializer = Arc<
    dyn Fn(
            &Value,
            InputContext<'_>,
            tokio::sync::watch::Receiver<bool>,
        ) -> Result<InitializedInput, String>
        + Send
        + Sync,
>;

pub type InputInitializer = fn(&Value, InputContext<'_>) -> Result<InitializedInput, String>;

#[derive(Default)]
pub struct InitializedInput {
    pub services: Object,
    pub cleanup: Option<Box<dyn FnOnce() + Send>>,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Default)]
pub(crate) struct CustomInputs {
    cleanups: Vec<Box<dyn FnOnce() + Send>>,
}

#[cfg(not(target_arch = "wasm32"))]
impl CustomInputs {
    pub(crate) fn add(&mut self, initialized: InitializedInput, services: &mut Object) {
        services.extend(initialized.services);
        if let Some(cleanup) = initialized.cleanup {
            self.cleanups.push(cleanup);
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl Drop for CustomInputs {
    fn drop(&mut self) {
        while let Some(cleanup) = self.cleanups.pop() {
            // Cleanup of one input must not prevent cleanup of the others.
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(cleanup));
        }
    }
}
