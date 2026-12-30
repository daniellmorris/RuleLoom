# RuleLoom native input ABI v1

A plugin is a shared library exporting `ruleloom_native_input_v1`. The runner
checks both the symbol and the descriptor version before registering the input.
The public definitions are available as a [C header](include/ruleloom_native_input.h)
and [Rust bindings](src/lib.rs). The runner and plugin must use the same OS,
CPU architecture and compatible platform ABI. The compiler versions can differ.

## Install and enable

Build the plugin as a shared library. Place it in an operator-managed directory
and set `RULELOOM_NATIVE_INPUT_DIR` to that directory's absolute path. Keep the
directory and its libraries writable only by trusted operators. Loading a
library executes code with the runner's privileges, including during config
validation. Install or update libraries while the runner is stopped.

```yaml
plugins:
  - source: native
    name: ruleloom_lan_device
```

The name is a library stem. The runner adds the platform prefix and suffix.
For instance, this name resolves to `libruleloom_lan_device.so` on Linux and
`libruleloom_lan_device.dylib` on macOS. Only installed libraries in the
configured directory are eligible. This source also works for mounted runner
configuration. Browser simulation has no shared-library loader.

For automatic installation, package the shared library as a GitHub release
asset and use [the pinned GitHub Release source](../../docs/CONFIGURATION.md#native-inputs-from-github-releases).

## Call contract

- The entry function returns a pointer to an immutable descriptor readable
  while the library is loaded. `version` is its first field. The input type
  is a UTF-8 string of 1–128 ASCII letters, digits, hyphens or underscores.
  Both lifecycle functions are required.
- `start` receives a borrowed host table and the root of the resolved input
  configuration. The table pointer and all configuration nodes and string
  spans returned by its getters are valid only during `start`. Copy the
  configuration values and any needed callback pointers and context before
  returning. Getters return null for absent members or out-of-range indices,
  and `INVALID` for scalar type mismatches.
- Return `OK` and write a non-null instance handle on success. On failure,
  report a diagnostic, clean up resources created so far, and leave the output
  null. The runner will call `stop` for any non-null handle written.
- Call `emit` with the configured trigger's zero-based index and up to 32
  fields. Each field has a unique nonempty UTF-8 key of at most 128 bytes and
  a text (at most 4096 bytes), unsigned 64-bit integer, or boolean (0 or 1)
  value. Spans must stay valid until the callback returns. A zero-length span
  can have a null pointer. The host copies event fields and queues the event.
  `UNAVAILABLE` indicates a full or closed queue. The queue is bounded to
  128 events per input and processes accepted events in order once the runner
  starts serving. A discarded preview never dispatches queued events. Each flow can
  read the input type and fields through `runtime.nativeInput.type` and
  `runtime.nativeInput.event`.
- `report` takes a UTF-8 diagnostic of at most 4096 bytes. Both callbacks
  may be used from a plugin worker thread. The context is valid until
  `stop` returns. Flow execution is asynchronous with respect to `emit`.
- `stop` releases the instance and joins all plugin workers before
  returning. A library may serve multiple input instances at the same time.
  Never unwind across the ABI or free memory allocated by the other side.

The ABI passes typed values and function pointers. It does not use a serialized
configuration or event protocol. Keep the exported v1 layouts and semantics
compatible. Publish incompatible changes under a new versioned symbol.
