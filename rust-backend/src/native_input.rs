use crate::{InitializedInput, InputContext, Object, Registry};
use libloading::Library;
use ruleloom_native_input_abi as abi;
use serde_json::Value;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot, watch};

pub(crate) fn installed_library(name: &str) -> Result<PathBuf, String> {
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Invalid native input library name.".into());
    }
    let directory = std::env::var_os("RULELOOM_NATIVE_INPUT_DIR")
        .ok_or("Set RULELOOM_NATIVE_INPUT_DIR to enable installed native inputs.")?;
    let directory = PathBuf::from(directory);
    if !directory.is_absolute() {
        return Err("RULELOOM_NATIVE_INPUT_DIR must be absolute.".into());
    }
    let directory = directory.canonicalize().map_err(|e| e.to_string())?;
    let filename = format!(
        "{}{}{}",
        std::env::consts::DLL_PREFIX,
        name,
        std::env::consts::DLL_SUFFIX
    );
    let path = directory
        .join(filename)
        .canonicalize()
        .map_err(|e| format!("Native input library {name}: {e}"))?;
    if path.parent() != Some(directory.as_path()) || !path.is_file() {
        return Err(format!(
            "Native input library {name} must be in the trusted directory."
        ));
    }
    Ok(path)
}

pub(crate) fn register(path: &Path, registry: &mut Registry) -> Result<(), String> {
    // The operator explicitly opts into executing libraries from their trusted directory.
    let library = unsafe { Library::new(path) }
        .map_err(|e| format!("Cannot load native input {}: {e}", path.display()))?;
    let (kind, start, stop) = unsafe {
        let entry = library
            .get::<abi::Entry>(abi::SYMBOL)
            .map_err(|e| format!("Native input {} has no v1 entry: {e}", path.display()))?;
        let descriptor = entry();
        if descriptor.is_null() || ptr::addr_of!((*descriptor).version).read() != abi::VERSION {
            return Err(format!(
                "Native input {} has an incompatible ABI version.",
                path.display()
            ));
        }
        let descriptor = &*descriptor;
        let kind = text(descriptor.input_type, 128)
            .filter(|kind| {
                !kind.is_empty()
                    && kind
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            })
            .ok_or("Native input descriptor has an invalid input type.")?;
        (
            kind.to_owned(),
            descriptor
                .start
                .ok_or("Native input has no start function.")?,
            descriptor
                .stop
                .ok_or("Native input has no stop function.")?,
        )
    };
    let library = Arc::new(library);
    let input_type = kind.clone();
    registry.register_native_input(
        &kind,
        Arc::new(move |input, context, activation| {
            start_input(
                &input_type,
                input,
                context,
                activation,
                start,
                stop,
                Arc::clone(&library),
            )
        }),
    )
}

struct Event {
    trigger: usize,
    fields: Object,
}

struct Bridge {
    tx: mpsc::Sender<Event>,
    trigger_count: usize,
    diagnostic: Mutex<Option<String>>,
}

struct Instance {
    // stop() owns the handle and must join plugin workers before the library or bridge is dropped.
    handle: usize,
    stop: abi::Stop,
    _bridge: Box<Bridge>,
    _library: Arc<Library>,
    shutdown: Option<oneshot::Sender<()>>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl Drop for Instance {
    fn drop(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        if self.handle != 0 {
            unsafe { (self.stop)(ptr::with_exposed_provenance_mut(self.handle)) };
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn start_input(
    kind: &str,
    input: &Value,
    context: InputContext<'_>,
    mut activation: watch::Receiver<bool>,
    start: abi::Start,
    stop: abi::Stop,
    library: Arc<Library>,
) -> Result<InitializedInput, String> {
    let triggers = input["triggers"]
        .as_array()
        .ok_or("Native input requires triggers.")?;
    let flows = triggers
        .iter()
        .map(|trigger| {
            trigger["flow"]
                .as_str()
                .map(str::to_owned)
                .ok_or("Native input trigger requires a flow.")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let (tx, mut rx) = mpsc::channel::<Event>(128);
    let (shutdown, mut stopped) = oneshot::channel();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let engine = context.engine;
    let mut bridge = Box::new(Bridge {
        tx,
        trigger_count: flows.len(),
        diagnostic: Mutex::new(None),
    });
    let host = abi::Host {
        context: ptr::from_mut(bridge.as_mut()).cast(),
        config: &CONFIG,
        emit,
        report,
    };
    let mut handle = ptr::null_mut();
    let result = unsafe { start(&host, ptr::from_ref(input).cast(), &mut handle) };
    let mut instance = Instance {
        handle: handle.expose_provenance(),
        stop,
        _bridge: bridge,
        _library: library,
        shutdown: Some(shutdown),
        worker: None,
    };
    if result != abi::OK || handle.is_null() {
        let detail = instance
            ._bridge
            .diagnostic
            .lock()
            .ok()
            .and_then(|v| v.clone());
        return Err(format!(
            "Native input {kind} failed to start (status {result}): {}",
            detail.as_deref().unwrap_or("no diagnostic")
        ));
    }
    let kind = kind.to_owned();
    instance.worker = Some(
        std::thread::Builder::new()
            .name(format!("ruleloom-{kind}"))
            .spawn(move || {
                runtime.block_on(async move {
                    tokio::select! {
                        biased;
                        _ = &mut stopped => return,
                        active = activation.wait_for(|active| *active) => {
                            if active.is_err() { return; }
                        }
                    }
                    loop {
                        let event = tokio::select! {
                            biased;
                            _ = &mut stopped => break,
                            event = rx.recv() => match event {
                                Some(event) => event,
                                None => break,
                            },
                        };
                        let flow = &flows[event.trigger];
                        let runtime = Object::from_iter([(
                            "nativeInput".into(),
                            serde_json::json!({"type": kind, "event": event.fields}),
                        )]);
                        tokio::select! {
                            biased;
                            _ = &mut stopped => break,
                            result = engine.execute_async(flow, Object::new(), runtime) => {
                                if let Err(error) = result {
                                    eprintln!("Native input {kind}, flow {flow}: {error}");
                                }
                            }
                        }
                    }
                })
            })
            .map_err(|e| e.to_string())?,
    );
    Ok(InitializedInput {
        services: Object::new(),
        cleanup: Some(Box::new(move || drop(instance))),
    })
}

// Every nonempty span is borrowed for the duration specified by the ABI.
unsafe fn text<'a>(bytes: abi::Bytes, max: usize) -> Option<&'a str> {
    if bytes.len == 0 {
        return Some("");
    }
    if bytes.ptr.is_null() || bytes.len > max {
        return None;
    }
    std::str::from_utf8(unsafe { std::slice::from_raw_parts(bytes.ptr, bytes.len) }).ok()
}

unsafe extern "C" fn emit(
    context: *mut c_void,
    trigger: usize,
    fields: *const abi::Field,
    count: usize,
) -> i32 {
    let Some(bridge) = (unsafe { context.cast::<Bridge>().as_ref() }) else {
        return abi::INVALID;
    };
    if trigger >= bridge.trigger_count || count > 32 || (count > 0 && fields.is_null()) {
        return abi::INVALID;
    }
    let fields = if count == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(fields, count) }
    };
    let mut event = Object::new();
    for field in fields {
        let Some(key) = (unsafe { text(field.key, 128) }).filter(|key| !key.is_empty()) else {
            return abi::INVALID;
        };
        let value = match field.kind {
            abi::TEXT => match unsafe { text(field.text, 4096) } {
                Some(value) => Value::from(value),
                None => return abi::INVALID,
            },
            abi::UNSIGNED => Value::from(field.number),
            abi::BOOLEAN if field.number <= 1 => Value::Bool(field.number != 0),
            _ => return abi::INVALID,
        };
        if event.insert(key.into(), value).is_some() {
            return abi::INVALID;
        }
    }
    match bridge.tx.try_send(Event {
        trigger,
        fields: event,
    }) {
        Ok(()) => abi::OK,
        Err(_) => abi::UNAVAILABLE,
    }
}

unsafe extern "C" fn report(context: *mut c_void, message: abi::Bytes) {
    if let (Some(bridge), Some(message)) = (unsafe { context.cast::<Bridge>().as_ref() }, unsafe {
        text(message, 4096)
    }) {
        if let Ok(mut diagnostic) = bridge.diagnostic.lock() {
            *diagnostic = Some(message.into());
        }
        eprintln!("Native input: {message}");
    }
}

static CONFIG: abi::ConfigApi = abi::ConfigApi {
    member,
    index,
    array_len,
    text: config_text,
    unsigned,
    boolean,
};

unsafe fn node<'a>(node: abi::Node) -> &'a Value {
    unsafe { node.cast::<Value>().as_ref() }.unwrap_or(&Value::Null)
}

unsafe extern "C" fn member(root: abi::Node, key: abi::Bytes) -> abi::Node {
    unsafe { text(key, 256).and_then(|key| node(root).get(key)) }
        .map_or(ptr::null(), |value| ptr::from_ref(value).cast())
}

unsafe extern "C" fn index(root: abi::Node, index: usize) -> abi::Node {
    unsafe { node(root) }
        .get(index)
        .map_or(ptr::null(), |value| ptr::from_ref(value).cast())
}

fn write_value<T>(output: *mut T, value: Option<T>) -> i32 {
    match value {
        Some(value) if !output.is_null() => {
            unsafe { output.write(value) };
            abi::OK
        }
        _ => abi::INVALID,
    }
}

unsafe extern "C" fn array_len(root: abi::Node, output: *mut usize) -> i32 {
    write_value(output, unsafe { node(root) }.as_array().map(Vec::len))
}

unsafe extern "C" fn config_text(root: abi::Node, output: *mut abi::Bytes) -> i32 {
    write_value(
        output,
        unsafe { node(root) }
            .as_str()
            .map(|s| abi::Bytes::new(s.as_bytes())),
    )
}

unsafe extern "C" fn unsigned(root: abi::Node, output: *mut u64) -> i32 {
    write_value(output, unsafe { node(root) }.as_u64())
}

unsafe extern "C" fn boolean(root: abi::Node, output: *mut u8) -> i32 {
    write_value(output, unsafe { node(root) }.as_bool().map(u8::from))
}
