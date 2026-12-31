#[allow(dead_code)]
mod input_type;

use core::ffi::c_void;
use ruleloom_native_input_abi as abi;

unsafe extern "C" fn start(
    host: *const abi::Host,
    _: abi::Node,
    instance: *mut *mut c_void,
) -> i32 {
    // Starter behavior: emit the first configured trigger once at startup.
    let host = unsafe { &*host };
    let result = unsafe { (host.emit)(host.context, 0, core::ptr::null(), 0) };
    if result == abi::OK {
        unsafe { instance.write(Box::into_raw(Box::new(0_u8)).cast()) };
    }
    result
}

unsafe extern "C" fn stop(instance: *mut c_void) {
    drop(unsafe { Box::from_raw(instance.cast::<u8>()) });
}

#[no_mangle]
pub extern "C" fn ruleloom_native_input_v1() -> *const abi::Plugin {
    const DESCRIPTOR: abi::Plugin = abi::Plugin {
        version: abi::VERSION,
        input_type: abi::Bytes::new(input_type::INPUT_TYPE.as_bytes()),
        start: Some(start),
        stop: Some(stop),
    };
    &DESCRIPTOR
}
