/**
 * Persists visualizer themes, one per model "signature" (its user sigs and
 * relations), so customizations survive re-running a model. In VS Code they
 * are kept by the extension (global state), not in the webview's localStorage.
 */
import { loadStoredTheme, storeTheme } from '../../host';
import { AlloyModel } from './model';
import { VizTheme } from './theme';

/** Identifies a model by the names of its non-builtin sigs and its relations. */
export function modelSignature(model: AlloyModel): string {
    const parts = [
        ...model.types.filter((t) => !t.isBuiltin).map((t) => t.key),
        ...model.relations.map((r) => r.key),
    ].sort();
    let hash = 5381;
    for (const ch of parts.join('|')) hash = ((hash * 33) ^ ch.charCodeAt(0)) >>> 0;
    return hash.toString(36);
}

export function loadTheme(signature: string): VizTheme | null {
    try {
        const raw = loadStoredTheme(signature);
        return raw ? VizTheme.fromJSON(raw) : null;
    } catch {
        return null;
    }
}

export function saveTheme(signature: string, theme: VizTheme): void {
    storeTheme(signature, theme.toJSON());
}
