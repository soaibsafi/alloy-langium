/**
 * The webview's link to the extension. Webviews cannot open modal dialogs or
 * download files, and their localStorage is not reliable, so these go through
 * the extension instead.
 */
import type { FromWebview, ToWebview } from './protocol';

interface VsCodeApi {
    postMessage(message: unknown): void
    getState(): unknown
    setState(state: unknown): void
}

declare function acquireVsCodeApi(): VsCodeApi;

const api: VsCodeApi = typeof acquireVsCodeApi === 'function'
    ? acquireVsCodeApi()
    : { postMessage: () => undefined, getState: () => undefined, setState: () => undefined };

let nextRequest = 1;
const confirms = new Map<number, (ok: boolean) => void>();
const evals = new Map<number, (r: { value?: string, error?: string }) => void>();
let themes: Record<string, unknown> = {};

export function post(message: FromWebview): void {
    api.postMessage(message);
}

/** Handles the replies to requests made here; returns true if the message was one. */
export function handleHostMessage(m: ToWebview): boolean {
    switch (m.type) {
        case 'confirmResult':
            confirms.get(m.requestId)?.(m.ok);
            confirms.delete(m.requestId);
            return true;
        case 'evalResult':
            evals.get(m.requestId)?.({ value: m.value, error: m.error });
            evals.delete(m.requestId);
            return true;
        case 'themes':
            themes = { ...m.themes };
            return true;
        default:
            return false;
    }
}

export function confirmDialog(message: string): Promise<boolean> {
    const requestId = nextRequest++;
    return new Promise(resolve => {
        confirms.set(requestId, resolve);
        post({ type: 'confirm', requestId, message });
    });
}

export function alertDialog(message: string): void {
    post({ type: 'alert', message });
}

export function evaluate(expr: string, state: number): Promise<{ value?: string, error?: string }> {
    const requestId = nextRequest++;
    return new Promise(resolve => {
        evals.set(requestId, resolve);
        post({ type: 'eval', requestId, expr, state });
    });
}

/** Saves a file through the extension's Save dialog. */
export async function saveBlob(fileName: string, blob: Blob): Promise<void> {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    post({ type: 'saveFile', fileName, data: btoa(binary), encoding: 'base64' });
}

export function loadStoredTheme(signature: string): unknown {
    return themes[signature];
}

export function storeTheme(signature: string, theme: unknown): void {
    themes[signature] = theme;
    post({ type: 'saveTheme', signature, theme });
}

/** Small UI preferences kept in the webview's state (survives hiding the panel). */
export function getPref<T>(key: string, fallback: T): T {
    const state = (api.getState() ?? {}) as Record<string, unknown>;
    return key in state ? state[key] as T : fallback;
}

export function setPref(key: string, value: unknown): void {
    const state = (api.getState() ?? {}) as Record<string, unknown>;
    api.setState({ ...state, [key]: value });
}
