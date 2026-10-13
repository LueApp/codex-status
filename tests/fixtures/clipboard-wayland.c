/* Isolated Wayland clipboard producer. Never connects to the user's desktop. */
#define main unused_reader_main
#include "../../native/clipboard-read.c"
#undef main
struct resource;
struct client;
static struct proxy *server_display;
static struct resource *(*resource_create)(struct client *, const struct interface *, int, uint32_t);
static void (*set_implementation)(struct resource *, const void *, void *, void (*)(struct resource *));
static void (*post_event)(struct resource *, uint32_t, ...);
static int (*resource_version)(struct resource *);
static const char *payload;
static void send_data(struct client *client, struct resource *offer, const char *type, int fd) {
    (void)client; (void)offer;
    if (!strcmp(type, "text/uri-list")) {
        const char *bytes = payload;
        size_t remaining = strlen(bytes);
        while (remaining) {
            ssize_t count = write(fd, bytes, remaining);
            if (count <= 0) break;
            remaining -= (size_t)count; bytes += count;
        }
    }
    close(fd);
}
static void noop_destroy(struct client *client, struct resource *resource) { (void)client; (void)resource; }
static const void *offer_impl[] = { (void *)send_data, (void *)noop_destroy };
static void get_device(struct client *client, struct resource *manager_resource, uint32_t id, struct resource *seat_resource) {
    (void)seat_resource;
    struct resource *device = resource_create(client, &device_interface, resource_version(manager_resource), id);
    struct resource *offer = resource_create(client, &offer_interface, 1, 0);
    set_implementation(offer, offer_impl, NULL, NULL);
    post_event(device, 0, offer);
    post_event(offer, 0, "text/plain");
    post_event(offer, 0, "text/uri-list");
    post_event(device, 1, offer);
}
static const void *manager_impl[] = { NULL, (void *)get_device, (void *)noop_destroy };
static void bind_manager(struct client *client, void *data, uint32_t version, uint32_t id) {
    (void)data;
    struct resource *resource = resource_create(client, &manager_interface, (int)version, id);
    set_implementation(resource, manager_impl, NULL, NULL);
}
static void bind_seat(struct client *client, void *data, uint32_t version, uint32_t id) {
    (void)data;
    struct resource *resource = resource_create(client, seat_interface, (int)version, id);
    post_event(resource, 0, 0u);
}
int main(int argc, char **argv) {
    if (argc != 3) return 1;
    payload = argv[1];
    int ext = !strcmp(argv[2], "ext");
    void *lib = dlopen("libwayland-server.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!lib) return 77;
    struct proxy *(*create_display)(void);
    const char *(*add_socket)(struct proxy *);
    void *(*create_global)(struct proxy *, const struct interface *, int, void *, void (*)(struct client *, void *, uint32_t, uint32_t));
    void (*run_display)(struct proxy *);
    SYMBOL(lib, create_display, "wl_display_create");
    SYMBOL(lib, add_socket, "wl_display_add_socket_auto");
    SYMBOL(lib, create_global, "wl_global_create");
    SYMBOL(lib, run_display, "wl_display_run");
    SYMBOL(lib, resource_create, "wl_resource_create");
    SYMBOL(lib, set_implementation, "wl_resource_set_implementation");
    SYMBOL(lib, post_event, "wl_resource_post_event");
    SYMBOL(lib, resource_version, "wl_resource_get_version");
    seat_interface = dlsym(lib, "wl_seat_interface");
    if (!seat_interface) return 1;
    offer_interface = (struct interface){ ext ? "ext_data_control_offer_v1" : "zwlr_data_control_offer_v1", 1, 2, offer_requests, 1, offer_events };
    device_requests[2].signature = ext ? "?o" : "2?o";
    device_events[3].signature = ext ? "?o" : "2?o";
    device_interface = (struct interface){ ext ? "ext_data_control_device_v1" : "zwlr_data_control_device_v1", ext ? 1 : 2, 3, device_requests, 4, device_events };
    device_types[0] = &device_interface; device_types[1] = seat_interface;
    manager_interface = (struct interface){ ext ? "ext_data_control_manager_v1" : "zwlr_data_control_manager_v1", ext ? 1 : 2, 3, manager_requests, 0, NULL };
    server_display = create_display();
    const char *socket = add_socket(server_display);
    if (!socket) return 1;
    create_global(server_display, seat_interface, 1, NULL, bind_seat);
    create_global(server_display, &manager_interface, manager_interface.version, NULL, bind_manager);
    puts(socket); fflush(stdout);
    run_display(server_display);
    return 0;
}
