/**
 * The webview's link to the extension. Webviews cannot open modal dialogs,
 * file dialogs or download files, and their localStorage is not reliable, so
 * these go through the extension instead.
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
/** Requests waiting for the extension's reply, by request id. */
const pending = new Map<number, (reply: ToWebview) => void>();
let themes: Record<string, unknown> = {};

export function post(message: FromWebview): void {
    api.postMessage(message);
}

/** Sends a request and resolves with the extension's reply to it. */
function request<T>(make: (requestId: number) => FromWebview, read: (reply: ToWebview) => T): Promise<T> {
    const requestId = nextRequest++;
    return new Promise(resolve => {
        pending.set(requestId, reply => resolve(read(reply)));
        post(make(requestId));
    });
}

/** Handles the replies to requests made here; returns true if the message was one. */
export function handleHostMessage(m: ToWebview): boolean {
    if (m.type === 'themes') {
        themes = { ...m.themes };
        return true;
    }
    if ('requestId' in m) {
        const resolve = pending.get(m.requestId);
        pending.delete(m.requestId);
        resolve?.(m);
        return true;
    }
    return false;
}

export function confirmDialog(message: string): Promise<boolean> {
    return request(requestId => ({ type: 'confirm', requestId, message }), r => r.type === 'confirmResult' && r.ok);
}

/** A modal question with buttons; resolves with the chosen button, or undefined if cancelled. */
export function askDialog(message: string, buttons: string[]): Promise<string | undefined> {
    return request(requestId => ({ type: 'ask', requestId, message, buttons }), r => (r.type === 'askResult' ? r.choice : undefined));
}

export function alertDialog(message: string): void {
    post({ type: 'alert', message });
}

/** A choice from a quick pick; undefined if cancelled. */
export function pickOption(title: string, options: string[], defaultValue?: string): Promise<string | undefined> {
    return request(requestId => ({ type: 'pick', requestId, title, options, defaultValue }), r => (r.type === 'pickResult' ? r.value : undefined));
}

export function evaluate(expr: string, state: number): Promise<{ value?: string, error?: string }> {
    return request(
        requestId => ({ type: 'eval', requestId, expr, state }),
        r => (r.type === 'evalResult' ? { value: r.value, error: r.error } : { error: 'No reply.' })
    );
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

/**
 * Saves text to `path`, or (without one) where the user chooses, proposing `fileName`.
 * Resolves with the path written, or undefined if cancelled.
 */
export function saveText(fileName: string, text: string, path?: string): Promise<string | undefined> {
    return request(
        requestId => ({ type: 'saveFile', requestId, fileName, data: text, encoding: 'utf8', path }),
        r => (r.type === 'fileSaved' ? r.path : undefined)
    );
}

/** Lets the user pick a text file; resolves with its path and text, or undefined if cancelled. */
export function openTextFile(title: string, extensions: string[]): Promise<{ path: string, text: string } | undefined> {
    return request(
        requestId => ({ type: 'openTextFile', requestId, title, extensions }),
        r => (r.type === 'fileOpened' && r.path !== undefined && r.text !== undefined ? { path: r.path, text: r.text } : undefined)
    );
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
