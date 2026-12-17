#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

/* Report every property mutation, even if the value has already reverted. */
static unsigned long read_word(Display *x, Window root, Atom property) {
    Atom type;
    int format;
    unsigned long count, remaining, word = 0;
    unsigned char *data = NULL;
    if (XGetWindowProperty(x, root, property, 0, 1, False, AnyPropertyType,
                           &type, &format, &count, &remaining, &data) != Success) {
        exit(2);
    }
    if (format == 32 && count == 1) word = *(unsigned long *)data;
    if (data != NULL) XFree(data);
    return word;
}

int main(int argc, char **argv) {
    Display *x = XOpenDisplay(NULL);
    if (x == NULL) return 2;
    Window root = DefaultRootWindow(x);
    Atom focus = XInternAtom(x, "_NET_ACTIVE_WINDOW", False);
    Atom desktop = XInternAtom(x, "_NET_CURRENT_DESKTOP", False);
    Atom state = XInternAtom(x, "_NET_WM_STATE", False);
    Atom marker = XInternAtom(x, "ANT_BACKGROUND_FOCUS_MARKER", False);
    XSelectInput(x, root, PropertyChangeMask);
    for (int i = 1; i < argc; i++) {
        char *end;
        errno = 0;
        unsigned long id = strtoul(argv[i], &end, 10);
        if (errno || end == argv[i] || *end || id == 0 || id > UINT32_MAX || id == root) return 2;
        XSelectInput(x, id, PropertyChangeMask | VisibilityChangeMask);
    }
    XSync(x, False);
    setvbuf(stdout, NULL, _IOLBF, 0);
    puts("{\"kind\":\"ready\"}");
    for (;;) {
        XEvent event;
        XNextEvent(x, &event);
        if (event.type == VisibilityNotify) {
            int visible = event.xvisibility.state;
            printf("{\"kind\":\"visibility\",\"value\":%lu,\"visibility\":\"%s\"}\n",
                   event.xvisibility.window, visible == VisibilityUnobscured ? "unobscured"
                   : visible == VisibilityPartiallyObscured ? "partial" : "full");
            continue;
        }
        if (event.type != PropertyNotify) continue;
        Atom atom = event.xproperty.atom;
        if (atom == state && event.xproperty.window != root) {
            printf("{\"kind\":\"state\",\"value\":%lu,\"time\":%lu}\n",
                   event.xproperty.window, event.xproperty.time);
            continue;
        }
        if (event.xproperty.window != root) continue;
        if (atom != focus && atom != desktop && atom != marker) continue;
        printf("{\"kind\":\"%s\",\"value\":%lu,\"time\":%lu}\n",
               atom == focus ? "window" : atom == desktop ? "workspace" : "barrier",
               read_word(x, root, atom), event.xproperty.time);
    }
}
