import { create } from "zustand";
import { nanoid } from "nanoid";
import { storage } from "@workbench/services/storage/runtime";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import type { CallScript } from "@infinite-canvas/shared/models";

type ScriptDirectory = {
    scripts: CallScript[];
    removedBuiltinIds: string[];
    /** 由已启用插件贡献、只读；同时保存给本地服务校验调用。 */
    pluginScripts: CallScript[];
};

type CallScriptStore = ScriptDirectory & {
    save: (script: CallScript) => Promise<void>;
    remove: (id: string) => Promise<void>;
    restore: (id: string) => Promise<void>;
    importScripts: (scripts: CallScript[]) => Promise<void>;
};

const directoryKey = "infinite-canvas:call_scripts";

export function updateCallScripts(change: (current: ScriptDirectory) => ScriptDirectory): Promise<void> {
    const saved = callScriptsSaved.catch(() => callScriptsReady).then(async () => {
        const current = useCallScriptStore.getState();
        const next = { pluginScripts: current.pluginScripts, ...change(current) };
        await storage.state.setItem(directoryKey, JSON.stringify({ state: next, version: 1 }));
        useCallScriptStore.setState(next);
        callScriptsLoaded = true;
    });
    callScriptsSaved = saved;
    void saved.catch(() => {
        // 这一笔的调用方仍收到失败，后续读取继续使用已保存的目录。
        if (callScriptsSaved === saved) callScriptsSaved = callScriptsReady;
    });
    return saved;
}

export const useCallScriptStore = create<CallScriptStore>(() => ({
    scripts: [],
    removedBuiltinIds: [],
    pluginScripts: [],
    save: (script) => updateCallScripts((state) => ({ scripts: [...state.scripts.filter((item) => item.id !== script.id), script], removedBuiltinIds: state.removedBuiltinIds.filter((id) => id !== script.id) })),
    remove: (id) => updateCallScripts((state) => ({ scripts: state.scripts.filter((item) => item.id !== id), removedBuiltinIds: builtinCallScripts.some((item) => item.id === id) ? [...new Set([...state.removedBuiltinIds, id])] : state.removedBuiltinIds })),
    restore: (id) => updateCallScripts((state) => ({ scripts: state.scripts.filter((item) => item.id !== id), removedBuiltinIds: state.removedBuiltinIds.filter((item) => item !== id) })),
    importScripts: (scripts) => updateCallScripts((state) => {
        const names = new Set(listCallScripts(state.scripts).map((item) => item.name));
        const imported = scripts.map((script) => {
            let name = script.name;
            for (let index = 2; names.has(name); index++) name = `${script.name} (${index})`;
            names.add(name);
            return { ...script, id: nanoid(), name };
        });
        return { scripts: [...state.scripts, ...imported], removedBuiltinIds: state.removedBuiltinIds };
    }),
}));

export let callScriptsLoaded = false;
export const callScriptsReady = storage.state.getItem<string>(directoryKey).then((value) => {
    if (value) {
        const record = JSON.parse(value) as { state: ScriptDirectory; version: number };
        if (record.version !== 1 || !Array.isArray(record.state?.scripts) || !Array.isArray(record.state?.removedBuiltinIds)) return;
        useCallScriptStore.setState(record.state);
    }
    callScriptsLoaded = true;
});
export let callScriptsSaved = callScriptsReady;

export function setPluginCallScripts(pluginScripts: CallScript[]) {
    return updateCallScripts((state) => ({ scripts: state.scripts, removedBuiltinIds: state.removedBuiltinIds, pluginScripts }));
}

export function listCallScripts(saved: CallScript[] = useCallScriptStore.getState().scripts, removedBuiltinIds: string[] = useCallScriptStore.getState().removedBuiltinIds, pluginScripts: CallScript[] = useCallScriptStore.getState().pluginScripts): CallScript[] {
    // 与 executeModel 一致：用户脚本优先于插件，插件优先于内置；保留目录展示顺序。
    return [...new Map([...builtinCallScripts.filter((script) => !removedBuiltinIds.includes(script.id)), ...pluginScripts, ...saved].map((script) => [script.id, script])).values()];
}

export function callScriptSource(id: string) {
    const state = useCallScriptStore.getState();
    return state.scripts.some((script) => script.id === id) ? "custom"
        : state.pluginScripts.some((script) => script.id === id) ? "plugin" : "builtin";
}
