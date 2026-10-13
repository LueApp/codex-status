/* Read copied-file references only, without changing clipboard ownership.
 * Desktop libraries are loaded at runtime; desktop development packages and
 * separately installed clipboard tools are not needed. The service bounds
 * this process's lifetime. Protocol license: native/PROTOCOL-LICENSE.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#define LIMIT (256 * 1024)
static const char *file_types[] = {
    "text/uri-list", "x-special/gnome-copied-files", "x-special/nautilus-clipboard"
};
static unsigned char output[LIMIT];
static size_t output_size;
static int append(const void *bytes, size_t size) {
    if (!size) return 1;
    if (size > LIMIT - output_size) return 0;
    memcpy(output + output_size, bytes, size);
    output_size += size;
    return 1;
}
/* Public libwayland-client ABI. */
struct proxy;
struct interface;
struct message {
    const char *name, *signature;
    const struct interface **types;
};
struct interface {
    const char *name;
    int version, method_count;
    const struct message *methods;
    int event_count;
    const struct message *events;
};
static struct proxy *(*marshal)(struct proxy *, uint32_t, const struct interface *,
                                uint32_t, uint32_t, ...);
static int (*listener)(struct proxy *, void (**)(void), void *);
static struct proxy *(*display_connect)(const char *);
static int (*roundtrip)(struct proxy *);
static int (*flush)(struct proxy *);
static void (*disconnect_display)(struct proxy *);
static const struct interface *seat_interface, *registry_interface;
static struct proxy *registry, *seat, *manager, *selection;
static uint32_t manager_version;
static int selection_received;
static struct interface offer_interface, device_interface, manager_interface;
static const struct interface *offer_types[] = { &offer_interface };
static const struct interface *device_types[2];
static const struct message offer_requests[] = {
    { "receive", "sh", NULL }, { "destroy", "", NULL }
};
static const struct message offer_events[] = { { "offer", "s", NULL } };
static struct message device_requests[] = {
    { "set_selection", "?o", NULL }, { "destroy", "", NULL },
    { "set_primary_selection", "?o", NULL }
};
static struct message device_events[] = {
    { "data_offer", "n", offer_types }, { "selection", "?o", offer_types },
    { "finished", "", NULL }, { "primary_selection", "?o", offer_types }
};
static const struct message manager_requests[] = {
    { "create_data_source", "n", NULL }, { "get_data_device", "no", device_types },
    { "destroy", "", NULL }
};
struct offer { struct proxy *proxy; const char *type; };
static struct offer offers[64];
static size_t offer_count;
static void offered_type(void *data, struct proxy *proxy, const char *type) {
    (void)proxy;
    struct offer *offer = data;
    for (size_t i = 0; i < sizeof(file_types) / sizeof(file_types[0]); i++)
        if (!strcmp(type, file_types[i]) &&
            (!offer->type || !strcmp(type, file_types[0]))) offer->type = file_types[i];
}
static void (*offer_listener[])(void) = { (void (*)(void))offered_type };
static void offered(void *data, struct proxy *device, struct proxy *proxy) {
    (void)data; (void)device;
    if (offer_count == sizeof(offers) / sizeof(offers[0])) return;
    struct offer *offer = &offers[offer_count++];
    offer->proxy = proxy;
    listener(proxy, offer_listener, offer);
}
static void selected(void *data, struct proxy *device, struct proxy *proxy) {
    (void)data; (void)device;
    if (!selection_received) { selection = proxy; selection_received = 1; }
}
static void finished(void *data, struct proxy *device) { (void)data; (void)device; }
static void primary(void *data, struct proxy *device, struct proxy *proxy) {
    (void)data; (void)device; (void)proxy;
}
static void (*device_listener[])(void) = {
    (void (*)(void))offered, (void (*)(void))selected,
    (void (*)(void))finished, (void (*)(void))primary
};
static void seat_capabilities(void *data, struct proxy *proxy, uint32_t flags) {
    (void)data; (void)proxy; (void)flags;
}
static void seat_name(void *data, struct proxy *proxy, const char *name) {
    (void)data; (void)proxy; (void)name;
}
static void (*seat_listener[])(void) = {
    (void (*)(void))seat_capabilities, (void (*)(void))seat_name
};
static void global(void *data, struct proxy *reg, uint32_t id,
                   const char *name, uint32_t version) {
    (void)data;
    if (!seat && !strcmp(name, "wl_seat")) {
        seat = marshal(reg, 0, seat_interface, 1, 0, id, name, 1u, NULL);
        if (seat) listener(seat, seat_listener, NULL);
    }
    if (!strcmp(name, "ext_data_control_manager_v1") ||
        (!manager && !strcmp(name, "zwlr_data_control_manager_v1"))) {
        int use_ext = !strcmp(name, "ext_data_control_manager_v1");
        manager_version = use_ext ? 1 : (version >= 2 ? 2 : 1);
        offer_interface = (struct interface){
            use_ext ? "ext_data_control_offer_v1" : "zwlr_data_control_offer_v1",
            1, 2, offer_requests, 1, offer_events
        };
        device_requests[2].signature = use_ext ? "?o" : "2?o";
        device_events[3].signature = use_ext ? "?o" : "2?o";
        device_interface = (struct interface){
            use_ext ? "ext_data_control_device_v1" : "zwlr_data_control_device_v1",
            use_ext ? 1 : 2, 3, device_requests, 4, device_events
        };
        device_types[0] = &device_interface;
        device_types[1] = seat_interface;
        manager_interface = (struct interface){
            use_ext ? "ext_data_control_manager_v1" : "zwlr_data_control_manager_v1",
            (int)manager_version, 3, manager_requests, 0, NULL
        };
        manager = marshal(reg, 0, &manager_interface, manager_version, 0,
                          id, name, manager_version, NULL);
    }
}
static void removed(void *data, struct proxy *reg, uint32_t id) {
    (void)data; (void)reg; (void)id;
}
static void (*registry_listener[])(void) = {
    (void (*)(void))global, (void (*)(void))removed
};
#define SYMBOL(lib, variable, name) \
    do { *(void **)(&(variable)) = dlsym(lib, name); if (!(variable)) return 1; } while (0)
static int wayland(void) {
    void *lib = dlopen("libwayland-client.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!lib) return 1;
    SYMBOL(lib, marshal, "wl_proxy_marshal_flags");
    SYMBOL(lib, listener, "wl_proxy_add_listener");
    SYMBOL(lib, display_connect, "wl_display_connect");
    SYMBOL(lib, roundtrip, "wl_display_roundtrip");
    SYMBOL(lib, flush, "wl_display_flush");
    SYMBOL(lib, disconnect_display, "wl_display_disconnect");
    seat_interface = dlsym(lib, "wl_seat_interface");
    registry_interface = dlsym(lib, "wl_registry_interface");
    if (!seat_interface || !registry_interface) return 1;
    struct proxy *display = display_connect(NULL);
    if (!display) return 1;
    registry = marshal(display, 1, registry_interface, 1, 0, NULL);
    if (!registry || listener(registry, registry_listener, NULL) < 0 ||
        roundtrip(display) < 0 || !seat || !manager) return 1;
    struct proxy *device = marshal(manager, 1, &device_interface, manager_version, 0, NULL, seat);
    if (!device || listener(device, device_listener, NULL) < 0 || roundtrip(display) < 0) return 1;
    const char *type = NULL;
    for (size_t i = 0; i < offer_count; i++)
        if (offers[i].proxy == selection) type = offers[i].type;
    if (!type) { disconnect_display(display); return 0; }
    int pipes[2];
    if (pipe(pipes) < 0) return 1;
    marshal(selection, 0, NULL, 1, 0, type, pipes[1]);
    if (flush(display) < 0) return 1;
    close(pipes[1]);
    unsigned char bytes[8192];
    for (;;) {
        ssize_t count = read(pipes[0], bytes, sizeof(bytes));
        if (count < 0 && errno == EINTR) continue;
        if (count < 0) return 1;
        if (!count) break;
        if (!append(bytes, (size_t)count)) return 2;
    }
    close(pipes[0]);
    disconnect_display(display);
    return 0;
}
/* Public Xlib ABI. XEvent occupies 24 longs on 32- and 64-bit Xlib. */
typedef unsigned long atom, window;
typedef void display;
union event {
    int type;
    long pad[24];
    struct { int type; unsigned long serial; int sent; display *d;
        window requestor; atom selection, target, property; unsigned long time; } selection;
    struct { int type; unsigned long serial; int sent; display *d;
        window w; atom property; unsigned long time; int state; } property;
};
static display *(*open_display)(const char *);
static window (*root_window)(display *);
static window (*create_window)(display *, window, int, int, unsigned, unsigned, unsigned,
                                unsigned long, unsigned long);
static atom (*intern_atom)(display *, const char *, int);
static int (*convert_selection)(display *, atom, atom, atom, window, unsigned long);
static int (*next_event)(display *, union event *);
static int (*get_property)(display *, window, atom, long, long, int, atom,
                          atom *, int *, unsigned long *, unsigned long *, unsigned char **);
static int (*free_data)(void *);
static int (*select_input)(display *, window, long);
static int (*delete_property)(display *, window, atom);
static int (*xflush)(display *);
static int (*close_display)(display *);
static int x11(void) {
    void *lib = dlopen("libX11.so.6", RTLD_NOW | RTLD_LOCAL);
    if (!lib) return 1;
    SYMBOL(lib, open_display, "XOpenDisplay");
    SYMBOL(lib, root_window, "XDefaultRootWindow");
    SYMBOL(lib, create_window, "XCreateSimpleWindow");
    SYMBOL(lib, intern_atom, "XInternAtom");
    SYMBOL(lib, convert_selection, "XConvertSelection");
    SYMBOL(lib, next_event, "XNextEvent");
    SYMBOL(lib, get_property, "XGetWindowProperty");
    SYMBOL(lib, free_data, "XFree");
    SYMBOL(lib, select_input, "XSelectInput");
    SYMBOL(lib, delete_property, "XDeleteProperty");
    SYMBOL(lib, xflush, "XFlush");
    SYMBOL(lib, close_display, "XCloseDisplay");
    display *d = open_display(NULL);
    if (!d) return 1;
    window w = create_window(d, root_window(d), 0, 0, 1, 1, 0, 0, 0);
    atom clipboard = intern_atom(d, "CLIPBOARD", 0);
    atom property = intern_atom(d, "CODEX_STATUS_FILE_PATHS", 0);
    atom targets = intern_atom(d, "TARGETS", 0);
    atom incr = intern_atom(d, "INCR", 0), chosen = 0;
    select_input(d, w, 1L << 22);
    for (int phase = 0; phase < 2; phase++) {
        convert_selection(d, clipboard, phase ? chosen : targets, property, w, 0);
        union event event;
        do { next_event(d, &event); } while (event.type != 31);
        if (!event.selection.property) { close_display(d); return phase ? 1 : 0; }
        atom actual;
        int format;
        unsigned long count, remaining;
        unsigned char *bytes = NULL;
        if (get_property(d, w, property, 0, LIMIT / 4, 0, 0,
                         &actual, &format, &count, &remaining, &bytes)) return 1;
        if (!phase) {
            if (format == 32 && !remaining) {
                for (size_t type = 0; type < sizeof(file_types) / sizeof(file_types[0]) && !chosen; type++) {
                    atom offered = intern_atom(d, file_types[type], 0);
                    for (unsigned long i = 0; i < count; i++)
                        if (((atom *)bytes)[i] == offered) chosen = offered;
                }
            }
            if (bytes) free_data(bytes);
            delete_property(d, w, property);
            if (!chosen) { close_display(d); return 0; }
        } else if (actual == incr) {
            if (bytes) free_data(bytes);
            delete_property(d, w, property);
            xflush(d);
            for (;;) {
                do { next_event(d, &event); }
                while (event.type != 28 || event.property.property != property || event.property.state != 0);
                bytes = NULL;
                if (get_property(d, w, property, 0, LIMIT / 4, 1, 0,
                                 &actual, &format, &count, &remaining, &bytes)) return 1;
                if (format != 8 || remaining || !append(bytes, count)) return 2;
                if (bytes) free_data(bytes);
                xflush(d);
                if (!count) break;
            }
        } else {
            if (format != 8 || remaining || !append(bytes, count)) return 2;
            if (bytes) free_data(bytes);
        }
    }
    close_display(d);
    return 0;
}
int main(int argc, char **argv) {
    alarm(3);
    if (argc != 2) return 1;
    int result = !strcmp(argv[1], "wayland") ? wayland() :
                 !strcmp(argv[1], "x11") ? x11() : 1;
    if (!result && output_size && fwrite(output, 1, output_size, stdout) != output_size) return 1;
    return result;
}
