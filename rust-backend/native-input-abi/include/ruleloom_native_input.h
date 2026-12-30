#ifndef RULELOOM_NATIVE_INPUT_H
#define RULELOOM_NATIVE_INPUT_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#if defined(_WIN32)
#define RULELOOM_EXPORT __declspec(dllexport)
#else
#define RULELOOM_EXPORT __attribute__((visibility("default")))
#endif

enum {
    RULELOOM_ABI_V1 = 1,
    RULELOOM_OK = 0,
    RULELOOM_INVALID = 1,
    RULELOOM_UNAVAILABLE = 2,
    RULELOOM_TEXT = 1,
    RULELOOM_UNSIGNED = 2,
    RULELOOM_BOOLEAN = 3
};

typedef struct {
    const uint8_t *ptr;
    size_t len;
} ruleloom_bytes;

typedef const void *ruleloom_node;

typedef struct {
    ruleloom_node (*member)(ruleloom_node, ruleloom_bytes);
    ruleloom_node (*index)(ruleloom_node, size_t);
    int32_t (*array_len)(ruleloom_node, size_t *);
    int32_t (*text)(ruleloom_node, ruleloom_bytes *);
    int32_t (*unsigned_value)(ruleloom_node, uint64_t *);
    int32_t (*boolean)(ruleloom_node, uint8_t *);
} ruleloom_config_v1;

typedef struct {
    ruleloom_bytes key;
    uint32_t kind;
    ruleloom_bytes text;
    uint64_t number;
} ruleloom_field_v1;

typedef struct {
    void *context;
    const ruleloom_config_v1 *config;
    int32_t (*emit)(void *, size_t, const ruleloom_field_v1 *, size_t);
    void (*report)(void *, ruleloom_bytes);
} ruleloom_host_v1;

typedef struct {
    uint32_t version;
    ruleloom_bytes input_type;
    int32_t (*start)(const ruleloom_host_v1 *, ruleloom_node, void **);
    void (*stop)(void *);
} ruleloom_plugin_v1;

RULELOOM_EXPORT const ruleloom_plugin_v1 *ruleloom_native_input_v1(void);

#ifdef __cplusplus
}
#endif
#endif
