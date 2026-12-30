#include "ruleloom_native_input.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef FIXTURE_VERSION
#define FIXTURE_VERSION RULELOOM_ABI_V1
#endif

#define BYTES(s) { (const uint8_t *)(s), sizeof(s) - 1 }

static int32_t start(const ruleloom_host_v1 *host, ruleloom_node input, void **handle) {
    ruleloom_bytes key = BYTES("stopFile");
    ruleloom_bytes path;
    if (host->config->text(host->config->member(input, key), &path) != RULELOOM_OK) {
        return RULELOOM_INVALID;
    }
    char *copy = malloc(path.len + 1);
    if (copy == NULL) {
        return RULELOOM_UNAVAILABLE;
    }
    memcpy(copy, path.ptr, path.len);
    copy[path.len] = 0;
    ruleloom_field_v1 fields[] = {
        { BYTES("message"), RULELOOM_TEXT, BYTES("loaded"), 0 },
        { BYTES("count"), RULELOOM_UNSIGNED, { NULL, 0 }, 42 },
        { BYTES("ready"), RULELOOM_BOOLEAN, { NULL, 0 }, 1 }
    };
    if (host->emit(host->context, 1, fields, 3) != RULELOOM_INVALID
        || host->emit(host->context, 0, fields, 3) != RULELOOM_OK) {
        free(copy);
        return RULELOOM_INVALID;
    }
    *handle = copy;
    return RULELOOM_OK;
}

static void stop(void *handle) {
    FILE *file = fopen(handle, "w");
    if (file != NULL) {
        fputs("stopped", file);
        fclose(file);
    }
    free(handle);
}

RULELOOM_EXPORT const ruleloom_plugin_v1 *ruleloom_native_input_v1(void) {
    static const ruleloom_plugin_v1 plugin = {
        FIXTURE_VERSION, BYTES("fixture"), start, stop
    };
    return &plugin;
}
