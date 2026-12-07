// a11y_win.cc — the Windows accessibility bridge: an MSAA IAccessible served over
// WM_GETOBJECT, answering from the AS3 side's AccessibilityImplementation.
//
// WHY MSAA AND NOT UIA
// -------------------
// AIR's `flash.accessibility` API IS MSAA: the twelve methods an
// AccessibilityImplementation answers are IAccessible's own, and `childID` /
// `CHILDID_SELF` / `getChildIDArray` are MSAA vocabulary. Windows still ships a
// UIA<->MSAA bridge, so a Narrator / NVDA / JAWS client reaches this tree through
// it. Implementing a UIA provider instead would have meant translating those
// twelve into UIA properties and inventing a mapping AIR never had.
//
// WHY THE WINDOW PROCEDURE IS SUBCLASSED
// --------------------------------------
// WM_GETOBJECT has to be ANSWERED, with an LRESULT. SDL_SetWindowsMessageHook
// returns void, so it cannot. Subclassing (SetWindowLongPtr GWL_WNDPROC) is the
// only way to both answer it and keep SDL's own window procedure in the chain --
// every message that is not WM_GETOBJECT is forwarded through CallWindowProc.
//
// WHY NODES HOLD A PATH AND NOT AN OBJECT POINTER
// ----------------------------------------------
// The AS3 objects behind this tree are GC-managed, and a screen reader holds an
// IAccessible for as long as it likes. A cached `DisplayObject*` would be a
// dangling pointer the moment the collector ran. So a node stores the child-index
// path from the stage root and resolves it on EVERY call: a node whose element is
// gone simply stops answering, which is also what MSAA expects of a dead element.
// The cost is an O(depth) walk per call, and accessibility traffic is rare.
//
// WHAT THIS BRIDGE DOES NOT DO
// ----------------------------
// AIR's twelve methods have no hit-test, no navigation, no description and no
// keyboard shortcut, so those IAccessible members are answered from what the API
// does provide (AccessibilityProperties, the live tree) or refused -- never
// invented. `put_accName` / `put_accValue` are E_NOTIMPL because the AS3 side has
// no setter for them.
#if !defined(_WIN32)
#error "a11y_win.cc is the Windows MSAA bridge"
#endif

// SDL FIRST, then the Windows headers. The other way round makes SDL_endian.h's
// own `_m_prefetch` collide with the compiler's builtin of the same name and the
// translation unit stops at an error; window_glue.cc includes SDL first for the
// same reason.
//
// __PRFCHWINTRIN_H is the same workaround window_glue.cc uses: SDL declares its own
// `_m_prefetch` "until the issue is fixed", and under clang that is a redefinition
// of a builtin. Claiming the header guard first leaves SDL's copy out and lets
// winnt.h's version win.
#define __PRFCHWINTRIN_H
#define SDL_MAIN_HANDLED
#include <SDL2/SDL.h>
#include <SDL2/SDL_syswm.h>

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <oleacc.h>
#include <oleauto.h>
#include <vector>
#include <cstring>
#include <cstdio>

#include "a11y_ops.h"

// Two MSAA/Win32 constants are missing from this SDK's headers as clang sees them,
// and both are ABI constants that have never changed:
//
//  * GWL_WNDPROC lives in winuser.h next to GWL_STYLE / GWL_EXSTYLE, which DO come
//    through, so it is the header's own conditional that drops it here.
//  * oleacc.h guards its whole STATE_SYSTEM_* block behind `#ifndef
//    STATE_SYSTEM_UNAVAILABLE`, and a header it pulls in already defines that one
//    -- so STATE_SYSTEM_NORMAL never gets defined while STATE_SYSTEM_FOCUSABLE
//    (defined elsewhere) does.
//
// #ifndef rather than a plain define: an SDK that DOES provide them wins, and the
// values below are the documented ones either way.
#ifndef GWL_WNDPROC
#define GWL_WNDPROC (-4)
#endif
#ifndef STATE_SYSTEM_NORMAL
#define STATE_SYSTEM_NORMAL 0
#endif

// ---------------------------------------------------------------- state ----

static const asc_a11y_ops* g_ops = NULL;
// AIR's Accessibility.active: "a client has asked for an accessible object".
static int g_client_seen = 0;
// The window the tree hangs off. One bridge, one window: every air-app target
// this compiler builds is a single-window program, and MSAA's own model is
// per-HWND.
static HWND g_hwnd = NULL;

namespace {

struct Sub {
    HWND hwnd;
    WNDPROC prev;
};
std::vector<Sub> g_subs;

WNDPROC prev_of(HWND h) {
    for (size_t i = 0; i < g_subs.size(); i++) {
        if (g_subs[i].hwnd == h) return g_subs[i].prev;
    }
    return NULL;
}

// -------------------------------------------------------------- the tree ----

// One exposed element, plus the nearest EXPOSED ancestor (MSAA wants a parent
// chain, and the parent is not always the display parent: an unexposed container
// is transparent, so its exposed descendants are lifted past it).
struct Entry {
    std::vector<int> path;
    std::vector<int> parent;
    bool has_parent;
    Entry() : has_parent(false) {}
};

void* resolve(const std::vector<int>& path) {
    if (g_ops == NULL || g_ops->root == NULL) return NULL;
    void* o = g_ops->root();
    for (size_t i = 0; i < path.size(); i++) {
        if (o == NULL) return NULL;
        int n = g_ops->child_count(o);
        if (path[i] < 0 || path[i] >= n) return NULL;
        o = g_ops->child_at(o, path[i]);
    }
    return o;
}

// AIR: an element takes part in the accessible tree when it has an
// AccessibilityImplementation, or failing that an AccessibilityProperties that is
// not `silent`. Everything else is invisible to a client -- and an invisible
// CONTAINER is transparent rather than a dead end, so its exposed descendants
// still appear.
bool exposed(void* o) {
    if (g_ops == NULL || o == NULL) return false;
    if (g_ops->impl_of(o) != NULL) return true;
    void* p = g_ops->props_of(o);
    if (p == NULL) return false;
    return g_ops->props_silent(p) == 0;
}

void collect(void* o, std::vector<int>& prefix, const std::vector<int>* ancestor,
             std::vector<Entry>& out, int depth) {
    if (o == NULL || depth > 64) return;
    int n = g_ops->child_count(o);
    for (int i = 0; i < n; i++) {
        void* c = g_ops->child_at(o, i);
        if (c == NULL) continue;
        prefix.push_back(i);
        if (exposed(c)) {
            Entry e;
            e.path = prefix;
            if (ancestor != NULL) { e.parent = *ancestor; e.has_parent = true; }
            out.push_back(e);
        } else {
            collect(c, prefix, ancestor, out, depth + 1);
        }
        prefix.pop_back();
    }
}

void root_entries(std::vector<Entry>& out) {
    out.clear();
    if (g_ops == NULL || g_ops->root == NULL) return;
    std::vector<int> prefix;
    collect(g_ops->root(), prefix, NULL, out, 0);
}

// ---------------------------------------------------------------- helpers ----

BSTR bstr_of(const char* s) {
    if (s == NULL) return NULL;
    int wlen = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (wlen <= 0) return NULL;
    std::vector<wchar_t> w((size_t)wlen + 1, 0);
    MultiByteToWideChar(CP_UTF8, 0, s, -1, &w[0], wlen);
    return SysAllocString(&w[0]);
}

// MSAA speaks VARIANT; AIR speaks childID. VT_I4 / VT_UI4 are ids, and a NULL
// VT_DISPATCH is how a client asks for the component itself.
bool child_of(VARIANT v, unsigned int* out) {
    if (v.vt == VT_I4) { *out = (unsigned int)v.lVal; return true; }
    if (v.vt == VT_UI4) { *out = v.ulVal; return true; }
    if (v.vt == VT_DISPATCH && v.pdispVal == NULL) { *out = CHILDID_SELF; return true; }
    return false;
}

void client_origin(long* ox, long* oy) {
    POINT pt;
    pt.x = 0;
    pt.y = 0;
    if (g_hwnd != NULL) ClientToScreen(g_hwnd, &pt);
    *ox = pt.x;
    *oy = pt.y;
}

}  // namespace

// ------------------------------------------------------------- the node ----

struct A11yNode;
struct A11yEnum;
IEnumVARIANT* make_a11y_enum(A11yNode* owner);

struct A11yNode : public IAccessible {
    LONG ref;
    bool is_root;
    std::vector<int> path;

    A11yNode(bool root, const std::vector<int>& p) : ref(1), is_root(root), path(p) {}

    // ---- IUnknown ----
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (ppv == NULL) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IDispatch || riid == IID_IAccessible) {
            *ppv = static_cast<IAccessible*>(this);
            AddRef();
            return S_OK;
        }
        if (riid == IID_IEnumVARIANT) {
            // oleacc's AccessibleChildren falls back to get_accChildCount +
            // get_accChild when there is no enumerator, and that fallback can only
            // hand a client the ORDINAL (1..N) -- never the implementation's own
            // childID. AIR's getChildIDArray IS the childID space, so the bridge
            // enumerates it itself.
            *ppv = static_cast<IEnumVARIANT*>(make_a11y_enum(this));
            return S_OK;
        }
        *ppv = NULL;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return (ULONG)InterlockedIncrement(&ref); }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG r = (ULONG)InterlockedDecrement(&ref);
        if (r == 0) delete this;
        return r;
    }

    // ---- IDispatch ----
    // A client reaches an IAccessible through its vtable; the automation members
    // are never used for MSAA and have no type info to answer with.
    HRESULT STDMETHODCALLTYPE GetTypeInfoCount(UINT* p) override {
        if (p != NULL) *p = 0;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetTypeInfo(UINT, LCID, ITypeInfo**) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetIDsOfNames(REFIID, LPOLESTR*, UINT, LCID, DISPID*) override {
        return E_NOTIMPL;
    }
    HRESULT STDMETHODCALLTYPE Invoke(DISPID, REFIID, LCID, WORD, DISPPARAMS*, VARIANT*,
                                     EXCEPINFO*, UINT*) override {
        return E_NOTIMPL;
    }

    // ---- the element behind this node ----
    void* obj() const { return is_root ? NULL : resolve(path); }
    void* impl() const {
        if (is_root) return NULL;
        void* o = resolve(path);
        return o == NULL ? NULL : g_ops->impl_of(o);
    }
    void* props() const {
        if (is_root) return NULL;
        void* o = resolve(path);
        return o == NULL ? NULL : g_ops->props_of(o);
    }

    // ---- IAccessible ----

    HRESULT STDMETHODCALLTYPE get_accChildCount(long* pcountChildren) override {
        if (pcountChildren == NULL) return E_POINTER;
        *pcountChildren = 0;
        if (g_ops == NULL) return S_FALSE;
        if (is_root) {
            std::vector<Entry> entries;
            root_entries(entries);
            *pcountChildren = (long)entries.size();
            return S_OK;
        }
        void* im = impl();
        if (im == NULL) return S_OK;  // a properties-only element has no children
        int n = g_ops->child_id_count(im);
        *pcountChildren = n < 0 ? 0 : n;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE get_accChild(VARIANT varChild, IDispatch** ppdispChild) override {
        if (ppdispChild == NULL) return E_POINTER;
        *ppdispChild = NULL;
        if (g_ops == NULL) return S_FALSE;
        unsigned int child = 0;
        if (!child_of(varChild, &child)) return S_FALSE;
        if (!is_root) {
            // An implementation's childID addresses a SIMPLE element: the client
            // keeps asking THIS object with that id, so there is no child object
            // to hand back. Returning one would let a client walk into a node
            // that answers nothing.
            return S_FALSE;
        }
        // MSAA numbers a container's children from 1 and reserves CHILDID_SELF (0)
        // for the container itself. Indexing the entry list with the RAW id made
        // the first child unreachable and the last one out of range; oleacc's
        // AccessibleChildren then falls back to handing the client a bare childID,
        // which makes it ask THIS object with that id and receive the window's own
        // role/state/name instead of the element's.
        if (child == CHILDID_SELF) {
            *ppdispChild = static_cast<IDispatch*>(static_cast<IAccessible*>(this));
            AddRef();
            return S_OK;
        }
        std::vector<Entry> entries;
        root_entries(entries);
        if (child == 0 || child > entries.size()) return S_FALSE;
        A11yNode* n = new A11yNode(false, entries[child - 1].path);
        *ppdispChild = static_cast<IDispatch*>(static_cast<IAccessible*>(n));
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE get_accParent(IDispatch** ppdispParent) override {
        if (ppdispParent == NULL) return E_POINTER;
        *ppdispParent = NULL;
        if (g_ops == NULL || is_root) return S_FALSE;
        std::vector<Entry> entries;
        root_entries(entries);
        for (size_t i = 0; i < entries.size(); i++) {
            if (entries[i].path != path) continue;
            if (!entries[i].has_parent) {
                A11yNode* root = new A11yNode(true, std::vector<int>());
                *ppdispParent = static_cast<IDispatch*>(static_cast<IAccessible*>(root));
                return S_OK;
            }
            A11yNode* p = new A11yNode(false, entries[i].parent);
            *ppdispParent = static_cast<IDispatch*>(static_cast<IAccessible*>(p));
            return S_OK;
        }
        return S_FALSE;
    }

    HRESULT STDMETHODCALLTYPE get_accName(VARIANT varChild, BSTR* pszName) override {
        if (pszName == NULL) return E_POINTER;
        *pszName = NULL;
        if (g_ops == NULL) return S_FALSE;
        unsigned int child = 0;
        if (!child_of(varChild, &child)) return S_FALSE;
        if (is_root) {
            if (child != CHILDID_SELF || g_hwnd == NULL) return S_FALSE;
            wchar_t buf[512];
            int n = GetWindowTextW(g_hwnd, buf, 511);
            if (n <= 0) return S_FALSE;
            *pszName = SysAllocStringLen(buf, (UINT)n);
            return *pszName != NULL ? S_OK : E_OUTOFMEMORY;
        }
        void* im = impl();
        const char* name = NULL;
        if (im != NULL) {
            name = g_ops->acc_name(im, child);
        } else {
            void* p = props();
            if (p != NULL) name = g_ops->props_name(p);
        }
        if (name == NULL) return S_FALSE;
        *pszName = bstr_of(name);
        return *pszName != NULL ? S_OK : E_OUTOFMEMORY;
    }

    HRESULT STDMETHODCALLTYPE get_accDescription(VARIANT varChild, BSTR* pszDescription) override {
        if (pszDescription == NULL) return E_POINTER;
        *pszDescription = NULL;
        if (g_ops == NULL || is_root) return S_FALSE;
        unsigned int child = 0;
        if (!child_of(varChild, &child)) return S_FALSE;
        // AIR's twelve have no description; AccessibilityProperties does, and it
        // is the documented place for it.
        void* p = props();
        const char* d = p == NULL ? NULL : g_ops->props_description(p);
        if (d == NULL) return S_FALSE;
        *pszDescription = bstr_of(d);
        return *pszDescription != NULL ? S_OK : E_OUTOFMEMORY;
    }

    HRESULT STDMETHODCALLTYPE get_accKeyboardShortcut(VARIANT varChild, BSTR* psz) override {
        if (psz == NULL) return E_POINTER;
        *psz = NULL;
        if (g_ops == NULL || is_root) return S_FALSE;
        unsigned int child = 0;
        if (!child_of(varChild, &child)) return S_FALSE;
        void* p = props();
        const char* s = p == NULL ? NULL : g_ops->props_shortcut(p);
        if (s == NULL) return S_FALSE;
        *psz = bstr_of(s);
        return *psz != NULL ? S_OK : E_OUTOFMEMORY;
    }

    HRESULT STDMETHODCALLTYPE get_accRole(VARIANT varChild, VARIANT* pvarRole) override {
        if (pvarRole == NULL) return E_POINTER;
        VariantInit(pvarRole);
        pvarRole->vt = VT_I4;
        pvarRole->lVal = ROLE_SYSTEM_CLIENT;
        if (g_ops == NULL) return S_FALSE;
        unsigned int child = 0;
        if (!child_of(varChild, &child)) return S_FALSE;
        if (is_root) {
            pvarRole->lVal = ROLE_SYSTEM_WINDOW;
            return S_OK;
        }
        void* im = impl();
        if (im == NULL) return S_OK;  // a properties-only element is a client area
        pvarRole->lVal = (long)g_ops->acc_role(im, child);
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE get_accState(VARIANT varChild, VARIANT* pvarState) override {
        if (pvarState == NULL) return E_POINTER;
        VariantInit(pvarState);
        pvarState->vt = VT_I4;
        pvarState->lVal = STATE_SYSTEM_NORMAL;
        if (g_ops == NULL) return S_FALSE;
        unsigned int child = 0;
        if (!child_of(varChild, &child)) return S_FALSE;
        if (is_root) {
            long st = STATE_SYSTEM_FOCUSABLE;
            if (g_hwnd != NULL && GetForegroundWindow() == g_hwnd) st |= STATE_SYSTEM_FOCUSED;
            pvarState->lVal = st;
            return S_OK;
        }
        void* im = impl();
        if (im == NULL) return S_OK;
        pvarState->lVal = (long)g_ops->acc_state(im, child);
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE get_accValue(VARIANT varChild, BSTR* pszValue) override {
        if (pszValue == NULL) return E_POINTER;
        *pszValue = NULL;
        if (g_ops == NULL || is_root) return S_FALSE;
        unsigned int child = 0;
        if (!child_of(varChild, &child)) return S_FALSE;
        void* im = impl();
        if (im == NULL) return S_FALSE;
        const char* v = g_ops->acc_value(im, child);
        if (v == NULL) return S_FALSE;
        *pszValue = bstr_of(v);
        return *pszValue != NULL ? S_OK : E_OUTOFMEMORY;
    }

    HRESULT STDMETHODCALLTYPE get_accDefaultAction(VARIANT varChild, BSTR* psz) override {
        if (psz == NULL) return E_POINTER;
        *psz = NULL;
        if (g_ops == NULL || is_root) return S_FALSE;
        unsigned int child = 0;
        if (!child_of(varChild, &child)) return S_FALSE;
        void* im = impl();
        if (im == NULL) return S_FALSE;
        const char* a = g_ops->acc_default_action(im, child);
        if (a == NULL) return S_FALSE;
        *psz = bstr_of(a);
        return *psz != NULL ? S_OK : E_OUTOFMEMORY;
    }

    HRESULT STDMETHODCALLTYPE get_accHelp(VARIANT, BSTR* pszHelp) override {
        if (pszHelp != NULL) *pszHelp = NULL;
        return S_FALSE;
    }

    HRESULT STDMETHODCALLTYPE get_accHelpTopic(BSTR* pszHelpFile, VARIANT, long* pidTopic) override {
        if (pszHelpFile != NULL) *pszHelpFile = NULL;
        if (pidTopic != NULL) *pidTopic = 0;
        return S_FALSE;
    }

    HRESULT STDMETHODCALLTYPE get_accFocus(VARIANT* pvarChild) override {
        if (pvarChild == NULL) return E_POINTER;
        VariantInit(pvarChild);
        if (g_ops == NULL) return S_FALSE;
        if (is_root) {
            // The focused element is whichever exposed node reports the focus; the
            // bridge cannot ask "who has the focus" directly, so it asks the
            // window: an unfocused window has no accessible focus at all.
            if (g_hwnd == NULL || GetForegroundWindow() != g_hwnd) return S_FALSE;
            pvarChild->vt = VT_I4;
            pvarChild->lVal = CHILDID_SELF;
            return S_OK;
        }
        void* im = impl();
        if (im == NULL) return S_FALSE;
        unsigned int f = g_ops->acc_focus(im);
        if (f == 0) return S_FALSE;
        pvarChild->vt = VT_I4;
        pvarChild->lVal = (LONG)f;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE get_accSelection(VARIANT* pvarChildren) override {
        if (pvarChildren == NULL) return E_POINTER;
        VariantInit(pvarChildren);
        if (g_ops == NULL || is_root) return S_FALSE;
        void* im = impl();
        if (im == NULL) return S_FALSE;
        int n = g_ops->acc_selection_count(im);
        if (n <= 0) return S_FALSE;  // AIR answers null, and null is not "empty"
        if (n == 1) {
            pvarChildren->vt = VT_I4;
            pvarChildren->lVal = (LONG)g_ops->acc_selection_at(im, 0);
            return S_OK;
        }
        VARIANT* items = (VARIANT*)malloc(sizeof(VARIANT) * (size_t)n);
        if (items == NULL) return E_OUTOFMEMORY;
        for (int i = 0; i < n; i++) {
            VariantInit(&items[i]);
            items[i].vt = VT_I4;
            items[i].lVal = (LONG)g_ops->acc_selection_at(im, i);
        }
        VARIANT arr;
        VariantInit(&arr);
        arr.vt = VT_ARRAY | VT_I4;
        arr.parray = SafeArrayCreateVector(VT_I4, 0, (ULONG)n);
        if (arr.parray == NULL) {
            free(items);
            return E_OUTOFMEMORY;
        }
        for (int i = 0; i < n; i++) {
            LONG v = items[i].lVal;
            SafeArrayPutElement(arr.parray, (LONG*)&i, &v);
        }
        free(items);
        *pvarChildren = arr;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE accLocation(long* pxLeft, long* pyTop, long* pcxWidth,
                                          long* pcyHeight, VARIANT varChild) override {
        if (pxLeft == NULL || pyTop == NULL || pcxWidth == NULL || pcyHeight == NULL) {
            return E_POINTER;
        }
        *pxLeft = 0;
        *pyTop = 0;
        *pcxWidth = 0;
        *pcyHeight = 0;
        if (g_ops == NULL) return S_FALSE;
        unsigned int child = 0;
        if (!child_of(varChild, &child)) return S_FALSE;
        if (is_root) {
            if (g_hwnd == NULL) return S_FALSE;
            RECT rc;
            if (!GetWindowRect(g_hwnd, &rc)) return S_FALSE;
            *pxLeft = rc.left;
            *pyTop = rc.top;
            *pcxWidth = rc.right - rc.left;
            *pcyHeight = rc.bottom - rc.top;
            return S_OK;
        }
        void* o = obj();
        if (o == NULL) return S_FALSE;
        // MSAA wants SCREEN pixels; AIR's accLocation is relative to the answering
        // component, so the component's own stage position is added here and the
        // window's client origin on top of that.
        double sx = 0, sy = 0, sw = 0, sh = 0;
        if (!g_ops->obj_stage_rect(o, &sx, &sy, &sw, &sh)) return S_FALSE;
        double rx = 0, ry = 0, rw = sw, rh = sh;
        void* im = impl();
        if (im != NULL) {
            double ax = 0, ay = 0, aw = 0, ah = 0;
            if (g_ops->acc_location(im, child, &ax, &ay, &aw, &ah)) {
                rx = ax;
                ry = ay;
                rw = aw;
                rh = ah;
            }
        }
        long ox = 0, oy = 0;
        client_origin(&ox, &oy);
        *pxLeft = (long)(ox + sx + rx);
        *pyTop = (long)(oy + sy + ry);
        *pcxWidth = (long)rw;
        *pcyHeight = (long)rh;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE accDoDefaultAction(VARIANT varChild) override {
        if (g_ops == NULL || is_root) return S_FALSE;
        unsigned int child = 0;
        if (!child_of(varChild, &child)) return S_FALSE;
        void* im = impl();
        if (im == NULL) return S_FALSE;
        g_ops->acc_do_default_action(im, child);
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE accSelect(long flagsSelect, VARIANT varChild) override {
        if (g_ops == NULL || is_root) return S_FALSE;
        unsigned int child = 0;
        if (!child_of(varChild, &child)) return S_FALSE;
        void* im = impl();
        if (im == NULL) return S_FALSE;
        g_ops->acc_select(im, (unsigned int)flagsSelect, child);
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE accHitTest(long xLeft, long yTop, VARIANT* pvarChild) override {
        if (pvarChild == NULL) return E_POINTER;
        VariantInit(pvarChild);
        if (g_ops == NULL) return S_FALSE;
        // AIR's twelve have no hit test, so the bridge answers it from the tree it
        // already has: the deepest exposed element whose screen rectangle contains
        // the point. A client asking "what is under the pointer" gets a real
        // answer rather than a refusal.
        std::vector<Entry> entries;
        root_entries(entries);
        long ox = 0, oy = 0;
        client_origin(&ox, &oy);
        int best = -1;
        long bestDepth = -1;
        for (size_t i = 0; i < entries.size(); i++) {
            void* o = resolve(entries[i].path);
            if (o == NULL) continue;
            double sx = 0, sy = 0, sw = 0, sh = 0;
            if (!g_ops->obj_stage_rect(o, &sx, &sy, &sw, &sh)) continue;
            long l = (long)(ox + sx), t = (long)(oy + sy);
            long r = l + (long)sw, b = t + (long)sh;
            if (xLeft < l || xLeft >= r || yTop < t || yTop >= b) continue;
            long depth = (long)entries[i].path.size();
            if (depth > bestDepth) {
                bestDepth = depth;
                best = (int)i;
            }
        }
        if (best < 0) return S_FALSE;
        A11yNode* n = new A11yNode(false, entries[(size_t)best].path);
        pvarChild->vt = VT_DISPATCH;
        pvarChild->pdispVal = static_cast<IDispatch*>(static_cast<IAccessible*>(n));
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE accNavigate(long navDir, VARIANT varStart,
                                          VARIANT* pvarEndUpAt) override {
        if (pvarEndUpAt == NULL) return E_POINTER;
        VariantInit(pvarEndUpAt);
        if (g_ops == NULL) return S_FALSE;
        unsigned int start = 0;
        if (!child_of(varStart, &start)) return S_FALSE;
        // Navigation is answered for the WINDOW's children (the exposed elements);
        // inside an implementation the childID space is the implementation's own,
        // and AIR's twelve expose no ordering for it.
        std::vector<Entry> entries;
        root_entries(entries);
        if (entries.empty()) return S_FALSE;
        if (is_root) {
            long idx = -1;
            switch (navDir) {
                case NAVDIR_FIRSTCHILD: idx = 0; break;
                case NAVDIR_LASTCHILD: idx = (long)entries.size() - 1; break;
                default: return S_FALSE;
            }
            if (idx < 0) return S_FALSE;
            A11yNode* n = new A11yNode(false, entries[(size_t)idx].path);
            pvarEndUpAt->vt = VT_DISPATCH;
            pvarEndUpAt->pdispVal = static_cast<IDispatch*>(static_cast<IAccessible*>(n));
            return S_OK;
        }
        long self = -1;
        for (size_t i = 0; i < entries.size(); i++) {
            if (entries[i].path == path) { self = (long)i; break; }
        }
        if (self < 0) return S_FALSE;
        long next = -1;
        switch (navDir) {
            case NAVDIR_NEXT: next = self + 1; break;
            case NAVDIR_PREVIOUS: next = self - 1; break;
            case NAVDIR_FIRSTCHILD: return S_FALSE;
            case NAVDIR_LASTCHILD: return S_FALSE;
            default: return S_FALSE;
        }
        if (next < 0 || next >= (long)entries.size()) return S_FALSE;
        A11yNode* n = new A11yNode(false, entries[(size_t)next].path);
        pvarEndUpAt->vt = VT_DISPATCH;
        pvarEndUpAt->pdispVal = static_cast<IDispatch*>(static_cast<IAccessible*>(n));
        return S_OK;
    }

    // AIR's twelve are getters only: an implementation cannot be told its name or
    // value, so there is nothing to write to.
    HRESULT STDMETHODCALLTYPE put_accName(VARIANT, BSTR) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE put_accValue(VARIANT, BSTR) override { return E_NOTIMPL; }
};

// ---------------------------------------------------------- the enumerator ----

// What a container's children ARE differs by level, and MSAA needs both:
//   * the window's children are full objects, so they are handed back as
//     VT_DISPATCH (one A11yNode each, in display order);
//   * an implementation's children are SIMPLE elements addressed by childID, and
//     the ids come from AIR's getChildIDArray -- not from 1..N. oleacc's
//     AccessibleChildren cannot express that without an enumerator, which is why
//     this one exists.
struct A11yEnum : public IEnumVARIANT {
    LONG ref;
    A11yNode* owner;
    std::vector<VARIANT> items;
    size_t pos;

    explicit A11yEnum(A11yNode* o) : ref(1), owner(o), pos(0) {
        owner->AddRef();
        if (g_ops == NULL) return;
        if (owner->is_root) {
            std::vector<Entry> entries;
            root_entries(entries);
            for (size_t i = 0; i < entries.size(); i++) {
                A11yNode* n = new A11yNode(false, entries[i].path);
                VARIANT v;
                VariantInit(&v);
                v.vt = VT_DISPATCH;
                v.pdispVal = static_cast<IDispatch*>(static_cast<IAccessible*>(n));
                items.push_back(v);
            }
            return;
        }
        void* im = owner->impl();
        if (im == NULL) return;
        int n = g_ops->child_id_count(im);
        for (int i = 0; i < n; i++) {
            VARIANT v;
            VariantInit(&v);
            v.vt = VT_I4;
            v.lVal = (LONG)g_ops->child_id_at(im, i);
            items.push_back(v);
        }
    }

    ~A11yEnum() {
        for (size_t i = 0; i < items.size(); i++) {
            if (items[i].vt == VT_DISPATCH && items[i].pdispVal != NULL) items[i].pdispVal->Release();
            VariantClear(&items[i]);
        }
        owner->Release();
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (ppv == NULL) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IEnumVARIANT) {
            *ppv = static_cast<IEnumVARIANT*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = NULL;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return (ULONG)InterlockedIncrement(&ref); }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG r = (ULONG)InterlockedDecrement(&ref);
        if (r == 0) delete this;
        return r;
    }

    HRESULT STDMETHODCALLTYPE Next(ULONG celt, VARIANT* rgelt, ULONG* pCeltFetched) override {
        if (rgelt == NULL) return E_POINTER;
        ULONG got = 0;
        while (got < celt && pos < items.size()) {
            VariantInit(&rgelt[got]);
            rgelt[got] = items[pos];
            if (rgelt[got].vt == VT_DISPATCH && rgelt[got].pdispVal != NULL) rgelt[got].pdispVal->AddRef();
            pos++;
            got++;
        }
        if (pCeltFetched != NULL) *pCeltFetched = got;
        return got == celt ? S_OK : S_FALSE;
    }
    HRESULT STDMETHODCALLTYPE Skip(ULONG celt) override {
        if (pos + celt > items.size()) { pos = items.size(); return S_FALSE; }
        pos += celt;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE Reset() override { pos = 0; return S_OK; }
    HRESULT STDMETHODCALLTYPE Clone(IEnumVARIANT** ppEnum) override {
        if (ppEnum == NULL) return E_POINTER;
        A11yEnum* e = new A11yEnum(owner);
        e->pos = pos;
        *ppEnum = static_cast<IEnumVARIANT*>(e);
        return S_OK;
    }
};

IEnumVARIANT* make_a11y_enum(A11yNode* owner) { return new A11yEnum(owner); }

// ------------------------------------------------------------ the window ----

static LRESULT CALLBACK a11y_wndproc(HWND h, UINT msg, WPARAM w, LPARAM l) {
    if (msg == WM_GETOBJECT && g_ops != NULL) {
        DWORD objid = (DWORD)l;
        if (objid == OBJID_CLIENT || objid == OBJID_WINDOW) {
            // From here on AIR's Accessibility.active is true: a client has asked.
            g_client_seen = 1;
            A11yNode* root = new A11yNode(true, std::vector<int>());
            LRESULT r = LresultFromObject(IID_IAccessible, w, (IUnknown*)root);
            root->Release();
            return r;
        }
    }
    WNDPROC prev = prev_of(h);
    if (prev != NULL) return CallWindowProc(prev, h, msg, w, l);
    return DefWindowProc(h, msg, w, l);
}

static void subclass(HWND h) {
    if (h == NULL || prev_of(h) != NULL) return;
    WNDPROC prev = (WNDPROC)SetWindowLongPtr(h, GWL_WNDPROC, (LONG_PTR)a11y_wndproc);
    if (prev == NULL) return;
    Sub s;
    s.hwnd = h;
    s.prev = prev;
    g_subs.push_back(s);
}

static void unsubclass(HWND h) {
    for (size_t i = 0; i < g_subs.size(); i++) {
        if (g_subs[i].hwnd != h) continue;
        SetWindowLongPtr(h, GWL_WNDPROC, (LONG_PTR)g_subs[i].prev);
        g_subs.erase(g_subs.begin() + (long)i);
        return;
    }
}

static HWND hwnd_of(void* sdl_window) {
    if (sdl_window == NULL) return NULL;
    SDL_SysWMinfo info;
    SDL_VERSION(&info.version);
    if (!SDL_GetWindowWMInfo((SDL_Window*)sdl_window, &info)) return NULL;
    if (info.subsystem != SDL_SYSWM_WINDOWS) return NULL;
    return info.info.win.window;
}

// --------------------------------------------------------------- exports ----

extern "C" {

void sk_a11y_register(const asc_a11y_ops* ops) {
    g_ops = ops;
    // The window may already exist -- an AS3 program creates it from
    // Stage.showWindow, and a manifest-driven build can register before that.
    // Whichever order they happen in, the subclass has to end up installed.
    if (g_ops != NULL && g_hwnd != NULL) subclass(g_hwnd);
}

int sk_a11y_is_active(void) { return g_client_seen; }

void sk_a11y_send_event(void* source, unsigned int eventType, unsigned int childID,
                        int nonStandard) {
    (void)source;  // one window per program: the event's source is this HWND
    (void)nonStandard;
    if (g_hwnd == NULL) return;
    NotifyWinEvent(eventType, g_hwnd, OBJID_CLIENT, (LONG)childID);
}

void sk_a11y_update_properties(void) {
    if (g_hwnd == NULL) return;
    // MSAA has no "everything changed" event. A name change on the client object
    // is the conventional signal for a client to re-read the tree, and it is the
    // event AIR's own updateProperties is documented to raise.
    NotifyWinEvent(EVENT_OBJECT_NAMECHANGE, g_hwnd, OBJID_CLIENT, CHILDID_SELF);
}

void sk_a11y_attach_window(void* sdl_window) {
    HWND h = hwnd_of(sdl_window);
    if (h == NULL) return;
    g_hwnd = h;
    // LresultFromObject runs on the WINDOW's own thread, from inside the window
    // procedure, and it is a COM call: with no apartment on that thread it fails
    // and WM_GETOBJECT answers 0, so a client gets no object at all. SDL does not
    // promise an apartment, so the bridge takes its own -- OleInitialize is
    // reference counted, so a host that already initialised COM is unaffected.
    OleInitialize(NULL);
    if (g_ops != NULL) subclass(h);
}

void sk_a11y_detach_window(void* sdl_window) {
    HWND h = hwnd_of(sdl_window);
    if (h == NULL) return;
    unsubclass(h);
    if (g_hwnd == h) g_hwnd = NULL;
}

}  // extern "C"
