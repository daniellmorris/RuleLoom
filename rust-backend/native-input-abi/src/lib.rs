//! C-compatible RuleLoom native input ABI, version 1.
//!
//! Both parties must use the same OS, architecture and compatible target ABI.
//! Pointers and callbacks must obey the lifetimes in the ABI reference.

use core::ffi::c_void;

pub const VERSION: u32 = 1;
pub const SYMBOL: &[u8] = b"ruleloom_native_input_v1\0";
pub const OK: i32 = 0;
pub const INVALID: i32 = 1;
pub const UNAVAILABLE: i32 = 2;
pub const TEXT: u32 = 1;
pub const UNSIGNED: u32 = 2;
pub const BOOLEAN: u32 = 3;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Bytes {
    pub ptr: *const u8,
    pub len: usize,
}

impl Bytes {
    pub const fn new(bytes: &[u8]) -> Self {
        Self {
            ptr: bytes.as_ptr(),
            len: bytes.len(),
        }
    }
}

pub type Node = *const c_void;

#[repr(C)]
pub struct ConfigApi {
    pub member: unsafe extern "C" fn(Node, Bytes) -> Node,
    pub index: unsafe extern "C" fn(Node, usize) -> Node,
    pub array_len: unsafe extern "C" fn(Node, *mut usize) -> i32,
    pub text: unsafe extern "C" fn(Node, *mut Bytes) -> i32,
    pub unsigned: unsafe extern "C" fn(Node, *mut u64) -> i32,
    pub boolean: unsafe extern "C" fn(Node, *mut u8) -> i32,
}

#[repr(C)]
pub struct Field {
    pub key: Bytes,
    pub kind: u32,
    pub text: Bytes,
    pub number: u64,
}

pub type Emit = unsafe extern "C" fn(*mut c_void, usize, *const Field, usize) -> i32;
pub type Report = unsafe extern "C" fn(*mut c_void, Bytes);

#[repr(C)]
pub struct Host {
    pub context: *mut c_void,
    pub config: *const ConfigApi,
    pub emit: Emit,
    pub report: Report,
}

pub type Start = unsafe extern "C" fn(*const Host, Node, *mut *mut c_void) -> i32;
pub type Stop = unsafe extern "C" fn(*mut c_void);

#[repr(C)]
pub struct Plugin {
    pub version: u32,
    pub input_type: Bytes,
    pub start: Option<Start>,
    pub stop: Option<Stop>,
}

pub type Entry = unsafe extern "C" fn() -> *const Plugin;
