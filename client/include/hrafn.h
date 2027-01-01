#pragma once
#include <stdint.h>
#include <stddef.h>
#ifdef __cplusplus
extern "C" {
#endif
// All calls on one instance are serialized by its owner. No callbacks.
typedef struct HrafnClient HrafnClient;
typedef struct {
    uint32_t kind, layer; // 1 = segment, 2 = filled rectangle. Coordinates in points.
    float x1, y1, x2, y2, width;
    uint32_t rgba; // 0xRRGGBBAA
} HrafnCommand;
typedef struct {
    uint64_t version;
    size_t count;
    const HrafnCommand *commands; // borrowed until the next event or destruction
} HrafnFrame;
HrafnClient *hrafn_create(void);
char *hrafn_event(HrafnClient *client, const char *json);
void hrafn_free_string(char *result);
HrafnFrame hrafn_frame(const HrafnClient *client);
void hrafn_destroy(HrafnClient *client);
#ifdef __cplusplus
}
#endif
