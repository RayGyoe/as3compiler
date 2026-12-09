/* a11y_ops.h — the seam between the generated AS3 code and the Windows MSAA
 * bridge (a11y_win.cc).
 *
 * WHY A TABLE OF FUNCTION POINTERS AND NOT DIRECT CALLS
 * ----------------------------------------------------
 * window_glue.cc's own rule: the glue "never needs to know the generated
 * function names". Everything a program emits is per-program -- the vtable
 * layout, the struct of a class, the C name of a method -- so a precompiled .o
 * cannot name any of it. The generated side therefore fills this table and hands
 * it over once; the bridge only ever calls through it.
 *
 * For the same reason the table carries SCALARS, never runtime types: the bridge
 * never sees an `as_array`, an `as_value` or a `Rectangle`. A length is an int, a
 * rectangle is four doubles, a string is a `const char*`.
 *
 * EXCEPTION ISOLATION LIVES ON THE GENERATED SIDE
 * -----------------------------------------------
 * `as_throw` longjmps through `as_jmp_stack`, and a longjmp must never cross a
 * COM boundary (or a C++ frame with destructors). Every entry below therefore
 * pushes its own jump buffer, answers through its return value when the AS3 side
 * throws, and pops again -- `acc_role` on an implementation that never overrode
 * AIR's base `get_accRole` (#2143) is the case that makes this mandatory: without
 * it a screen reader asking "what is this" would take the process down.
 *
 * The layout is duplicated by src/emit.ts (the generated .c cannot include a
 * vendor header), and test/unit pins the two field lists against each other.
 */
#ifndef ASC_A11Y_OPS_H
#define ASC_A11Y_OPS_H

#ifdef __cplusplus
extern "C" {
#endif

typedef struct asc_a11y_ops {
    /* ---- display list ------------------------------------------------- */
    /* The stage's root DisplayObject, or NULL when there is no stage. */
    void* (*root)(void);
    int (*child_count)(void* obj);
    void* (*child_at)(void* obj, int index);
    /* DisplayObject.accessibilityImplementation, or NULL. */
    void* (*impl_of)(void* obj);
    /* DisplayObject.accessibilityProperties, or NULL. */
    void* (*props_of)(void* obj);
    /* The display parent, or NULL. */
    void* (*parent_of)(void* obj);
    /* The object's bounding box in STAGE coordinates -- what getBounds(stage)
     * answers -- or 0 when it has none. MSAA wants SCREEN coordinates while
     * AIR's accLocation is relative to the answering component, so the bridge
     * needs this to place that rectangle on the desktop. */
    int (*obj_stage_rect)(void* obj, double* x, double* y, double* w, double* h);

    /* ---- the twelve MSAA methods, virtually dispatched ----------------- */
    /* Every one of these answers through its RETURN VALUE, never by throwing. */
    const char* (*acc_name)(void* impl, unsigned int childID);
    const char* (*acc_value)(void* impl, unsigned int childID);
    unsigned int (*acc_role)(void* impl, unsigned int childID);
    unsigned int (*acc_state)(void* impl, unsigned int childID);
    const char* (*acc_default_action)(void* impl, unsigned int childID);
    unsigned int (*acc_focus)(void* impl);
    /* get_accSelection(): -1 for AIR's null, else the length; ids via acc_selection_at. */
    int (*acc_selection_count)(void* impl);
    unsigned int (*acc_selection_at)(void* impl, int index);
    /* getChildIDArray(): -1 for AIR's null, else the length; ids via child_id_at. */
    int (*child_id_count)(void* impl);
    unsigned int (*child_id_at)(void* impl, int index);
    /* isLabeledBy(Rectangle) with the rectangle passed as four doubles. */
    int (*is_labeled_by_rect)(void* impl, double x, double y, double w, double h);
    /* accLocation(childID): 1 when a Rectangle came back, 0 for AIR's null. */
    int (*acc_location)(void* impl, unsigned int childID, double* x, double* y, double* w, double* h);
    void (*acc_do_default_action)(void* impl, unsigned int childID);
    void (*acc_select)(void* impl, unsigned int flag, unsigned int childID);

    /* ---- the text contracts (ISearchableText / ISimpleTextSelection) -- */
    /* Presence of the getter IS the declaration, so these are capability probes. */
    int (*has_search_text)(void* impl);
    const char* (*search_text)(void* impl);
    int (*has_text_selection)(void* impl);
    int (*selection_anchor)(void* impl);
    int (*selection_active)(void* impl);

    /* ---- AccessibilityProperties (the AIR fallback) -------------------- */
    const char* (*props_name)(void* props);
    const char* (*props_description)(void* props);
    const char* (*props_shortcut)(void* props);
    int (*props_force_simple)(void* props);
    int (*props_no_auto_label)(void* props);
    int (*props_silent)(void* props);

    /* ---- diagnostics --------------------------------------------------- */
    /* The message of the last error the guarded calls caught, or NULL. */
    const char* (*last_error_message)(void);
} asc_a11y_ops;

/* Registered once by the generated code. A NULL table disables the bridge. */
void sk_a11y_register(const asc_a11y_ops* ops);
/* AIR's Accessibility.active: a client has asked for an accessible object. */
int sk_a11y_is_active(void);
/* Accessibility.sendEvent(source, eventType, childID, nonStandard). */
void sk_a11y_send_event(void* source, unsigned int eventType,
                        unsigned int childID, int nonStandard);
/* Accessibility.updateProperties(). */
void sk_a11y_update_properties(void);
/* Window lifecycle, called by window_glue.cc so the bridge can subclass the
 * window procedure (SDL's own message hook returns void and cannot answer
 * WM_GETOBJECT with a LRESULT). */
void sk_a11y_attach_window(void* sdl_window);
void sk_a11y_detach_window(void* sdl_window);

#ifdef __cplusplus
}
#endif

#endif /* ASC_A11Y_OPS_H */
