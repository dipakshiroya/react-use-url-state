import { useCallback, useEffect, useRef, useState, Dispatch, SetStateAction } from "react";

/**
 * useUrlState
 * 
 * Features:
 * - Syncs a deep nested state object to the URL (query string or hash)
 * - Two-way sync: URL -> state (on load & popstate) and state -> URL (on changes)
 * - Debouncing for URL updates
 * - Versioning (embed a version tag into the serialized payload)
 * - Pluggable schema validation / coercion
 * - Two serialization modes: compact single-param (default) or flat dot-keys
 *
 * Usage:
 * const [state, setState] = useUrlState(defaultState, { param: 's', version: 'v1', debounceMs: 400 })
 */

type Validator<T> = (incoming: any) => { ok: boolean; value?: T; reason?: string };

export type Options<T> = {
    /** query param name to use when in single mode */
    param?: string;
    /** when true writes to location.hash instead of search */
    useHash?: boolean;
    /** debounce ms for writing URL when state changes */
    debounceMs?: number;
    /** semantic version string included in payload to detect incompatible shapes */
    version?: string;
    /** a validator/coercer function which returns {ok, value} */
    validator?: Validator<T>;
    /** serialization mode: 'single' | 'flat' */
    mode?: "single" | "flat";
    /** if true, push history entries for each change; default is replace (no extra history) */
    pushHistory?: boolean;
};

// helpers
const encodeBase64 = (str: string) => {
    try {
        if (typeof window !== "undefined" && typeof btoa === "function") {
            return btoa(unescape(encodeURIComponent(str)));
        }
        const Buf = (globalThis as any).Buffer;
        if (Buf && typeof Buf.from === "function") {
            return Buf.from(str, "utf8").toString("base64");
        }
        return "";
    } catch (e) {
        return "";
    }
};

const decodeBase64 = (b64: string) => {
    try {
        if (typeof window !== "undefined" && typeof atob === "function") {
            return decodeURIComponent(escape(atob(b64)));
        }
        const Buf = (globalThis as any).Buffer;
        if (Buf && typeof Buf.from === "function") {
            return Buf.from(b64, "base64").toString("utf8");
        }
        return "";
    } catch (e) {
        return "";
    }
};

const defaultValidator = <T,>(incoming: any): { ok: boolean; value?: T } => ({ ok: true as const, value: incoming });

function flattenObject(obj: any, prefix = ""): Record<string, string> {
    const out: Record<string, string> = {};
    if (obj == null) return out;
    if (typeof obj !== "object" || Array.isArray(obj)) {
        out[prefix || "root"] = JSON.stringify(obj);
        return out;
    }
    for (const key of Object.keys(obj)) {
        const val = obj[key];
        const path = prefix ? `${prefix}.${key}` : key;
        if (val != null && typeof val === "object" && !Array.isArray(val)) {
            const nested = flattenObject(val, path);
            for (const nk in nested) out[nk] = nested[nk];
        } else {
            out[path] = JSON.stringify(val);
        }
    }
    return out;
}

function unflattenObject(flat: Record<string, string>) {
    const out: any = {};
    for (const k in flat) {
        const parts = k.split(".");
        let cur = out;
        for (let i = 0; i < parts.length; i++) {
            const p = parts[i];
            if (i === parts.length - 1) {
                try {
                    cur[p] = JSON.parse(flat[k]);
                } catch (e) {
                    cur[p] = flat[k];
                }
            } else {
                cur[p] = cur[p] || {};
                cur = cur[p];
            }
        }
    }
    return out;
}

function readUrl(useHash: boolean) {
    if (typeof window === "undefined") return { search: "" };
    return useHash ? { search: window.location.hash.replace(/^#/, "") } : { search: window.location.search.replace(/^[?]/, "") };
}

function writeUrlSearch(newSearch: string, useHash: boolean, pushHistory: boolean) {
    if (typeof window === "undefined") return;
    if (useHash) {
        if (pushHistory) window.location.hash = newSearch ? `#${newSearch}` : "";
        else window.history.replaceState(null, "", newSearch ? `#${newSearch}` : "");
    } else {
        const newUrl = newSearch ? `${window.location.pathname}?${newSearch}${window.location.hash}` : `${window.location.pathname}${window.location.hash}`;
        if (pushHistory) window.history.pushState(null, "", newUrl);
        else window.history.replaceState(null, "", newUrl);
    }
}

export function useUrlState<T extends object>(
    defaultState: T,
    opts?: Options<T>
): [T, Dispatch<SetStateAction<T>>, () => void] {
    const {
        param = "s",
        useHash = false,
        debounceMs = 400,
        version = "v1",
        validator = defaultValidator,
        mode = "single",
        pushHistory = false,
    } = opts || {};

    const validatorRef = useRef<Validator<T>>(validator);
    validatorRef.current = validator;

    const [state, setState] = useState<T>(() => {
        // initial read from URL
        if (typeof window === "undefined") return defaultState;
        try {
            const { search } = readUrl(useHash);
            const params = new URLSearchParams(search);
            if (mode === "flat") {
                // collect keys that are not empty
                const flat: Record<string, string> = {};
                params.forEach((v, k) => {
                    if (k === "__v") return;
                    flat[k] = v;
                });
                const obj = unflattenObject(flat);
                const vr = params.get("__v");
                if (vr && vr !== version) return defaultState; // incompatible version
                const validated = validatorRef.current(obj);
                if (validated.ok) return { ...(defaultState as any), ...(validated.value as any) } as T;
                return defaultState;
            } else {
                // single param scheme
                const token = params.get(param);
                const vr = params.get("__v");
                if (!token) return defaultState;
                if (vr && vr !== version) return defaultState;
                const raw = decodeBase64(token);
                if (!raw) return defaultState;
                const parsed = JSON.parse(raw);
                const validated = validatorRef.current(parsed);
                if (validated.ok) return { ...(defaultState as any), ...(validated.value as any) } as T;
                return defaultState;
            }
        } catch (e) {
            console.warn("useUrlState: failed to parse URL state", e);
            return defaultState;
        }
    });

    const pendingRef = useRef<number | null>(null);
    const lastAppliedUrlRef = useRef<string | null>(null);

    // function to write current state to URL (debounced)
    const scheduleWrite = useCallback(
        (nextState: T) => {
            if (pendingRef.current) window.clearTimeout(pendingRef.current);
            pendingRef.current = window.setTimeout(() => {
                try {
                    const params = new URLSearchParams(readUrl(useHash).search);
                    if (mode === "flat") {
                        // remove existing flat keys (we'll replace)
                        // naive: remove all params except __v and any that don't match flattened keys
                        // For simplicity, we will wipe everything except __v and keep only flattened keys
                        const flat = flattenObject(nextState);
                        // clear all existing keys
                        params.forEach((_, key) => params.delete(key));
                        for (const k in flat) params.set(k, flat[k]);
                        params.set("__v", version);
                    } else {
                        const payload = { ...nextState } as any;
                        const raw = JSON.stringify(payload);
                        const token = encodeBase64(raw);
                        // clear param and set
                        params.delete(param);
                        params.set(param, token);
                        params.set("__v", version);
                    }
                    const newSearch = params.toString();
                    if (newSearch === lastAppliedUrlRef.current) return;
                    lastAppliedUrlRef.current = newSearch;
                    writeUrlSearch(newSearch, useHash, pushHistory);
                } catch (e) {
                    console.warn("useUrlState: failed to write URL state", e);
                }
            }, debounceMs);
        },
        [param, useHash, debounceMs, version, mode, pushHistory]
    );

    // write when state changes
    useEffect(() => {
        scheduleWrite(state);
        return () => {
            if (pendingRef.current) window.clearTimeout(pendingRef.current);
        };
    }, [state, scheduleWrite]);

    // popstate / hashchange handler: sync URL -> state
    useEffect(() => {
        const handler = () => {
            try {
                const { search } = readUrl(useHash);
                const params = new URLSearchParams(search);
                if (mode === "flat") {
                    const flat: Record<string, string> = {};
                    params.forEach((v, k) => {
                        if (k === "__v") return;
                        flat[k] = v;
                    });
                    const obj = unflattenObject(flat);
                    const vr = params.get("__v");
                    if (vr && vr !== version) return; // ignore incompatible
                    const validated = validatorRef.current(obj);
                    if (validated.ok) setState((s) => ({ ...(s as any), ...(validated.value as any) }));
                } else {
                    const token = params.get(param);
                    const vr = params.get("__v");
                    if (!token) return; // nothing to do
                    if (vr && vr !== version) return;
                    const raw = decodeBase64(token);
                    if (!raw) return;
                    const parsed = JSON.parse(raw);
                    const validated = validatorRef.current(parsed);
                    if (validated.ok) setState((s) => ({ ...(s as any), ...(validated.value as any) }));
                }
            } catch (e) {
                console.warn("useUrlState: failed to parse url on popstate", e);
            }
        };

        window.addEventListener(useHash ? "hashchange" : "popstate", handler);
        return () => window.removeEventListener(useHash ? "hashchange" : "popstate", handler);
    }, [param, useHash, version, mode]);

    // expose a function to force re-serialize immediately (cancel debounce)
    const flushToUrl = useCallback(() => {
        if (pendingRef.current) {
            window.clearTimeout(pendingRef.current);
            pendingRef.current = null;
        }
        // write sync (no debounce)
        try {
            const params = new URLSearchParams(readUrl(useHash).search);
            if (mode === "flat") {
                params.forEach((_, k) => params.delete(k));
                const flat = flattenObject(state);
                for (const k in flat) params.set(k, flat[k]);
                params.set("__v", version);
            } else {
                const raw = JSON.stringify(state as any);
                const token = encodeBase64(raw);
                params.delete(param);
                params.set(param, token);
                params.set("__v", version);
            }
            const newSearch = params.toString();
            if (newSearch === lastAppliedUrlRef.current) return;
            lastAppliedUrlRef.current = newSearch;
            writeUrlSearch(newSearch, useHash, pushHistory);
        } catch (e) {
            console.warn("useUrlState: flush failed", e);
        }
    }, [param, useHash, mode, state, version, pushHistory]);

    return [state, setState, flushToUrl];
}