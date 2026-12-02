import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { useGoodAIChannelId } from "@workbench/constant/usegoodai";
import { useConfigStore } from "@workbench/stores/use-config-store";
import {
    confirmUseGoodAIGroup, confirmUseGoodAIKey, getUseGoodAIBridgeView, requestUseGoodAIDirectory,
    requestUseGoodAIKeys, retryUseGoodAIBridge, subscribeUseGoodAIBridge,
} from "@workbench/services/channels/usegoodai-bridge";
import type { UseGoodAIRoute } from "@workbench/services/channels/usegoodai";
import { useGoodAIErrorText, type UseGoodAIDirectory, type UseGoodAIGroup, type UseGoodAIKeyChoice, type UseGoodAIKeyMetadata } from "@workbench/services/channels/usegoodai-messages";

type Choice = { group: UseGoodAIGroup; route: UseGoodAIRoute; bridge: ReturnType<typeof getUseGoodAIBridgeView>; options?: { keys: UseGoodAIKeyChoice[]; canCreate: boolean } };
const purposeLabel = { image: "画图", text: "文本" } as const;
const stateLabel = { qualified: "可连接", incompatible: "暂不支持", unknown: "待核实" } as const;
const errorCode = (error: unknown) => error instanceof Error ? error.message : "HOST_UNAVAILABLE";

export function UseGoodAIGroupDirectory({ signal, onConnected }: { signal: AbortSignal; onConnected: (id: string) => void }) {
    const bridge = useSyncExternalStore(subscribeUseGoodAIBridge, getUseGoodAIBridgeView);
    const channels = useConfigStore((state) => state.config.channels);
    const operation = useRef<AbortController | null>(null);
    const [directorySnapshot, setDirectory] = useState<{ value: UseGoodAIDirectory; bridge: typeof bridge }>();
    const [keySelection, setKeyChoice] = useState<{ value: UseGoodAIKeyMetadata; bridge: typeof bridge }>();
    const directory = directorySnapshot?.bridge === bridge ? directorySnapshot.value : undefined;
    const keyChoice = keySelection?.bridge === bridge ? keySelection.value : undefined;
    const groups = directory && "groups" in directory ? directory.groups : undefined;
    const keys = directory && "keys" in directory ? directory.keys : undefined;
    const [query, setQuery] = useState("");
    const [choice, setChoice] = useState<Choice>();
    const [selectedKey, setSelectedKey] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [refresh, setRefresh] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        operation.current?.abort();
        operation.current = null;
        setDirectory(undefined);
        setKeyChoice(undefined);
        setChoice(undefined);
        setBusy(false);
        setError("");
        if (bridge.status === "ready" && !signal.aborted) {
            const current = AbortSignal.any([signal, controller.signal]);
            void requestUseGoodAIDirectory(current).then((result) => {
                if (!current.aborted && getUseGoodAIBridgeView() === bridge) setDirectory({ value: result, bridge });
            })
                .catch((cause) => { if (!current.aborted) setError(errorCode(cause)); });
        }
        return () => {
            controller.abort();
            operation.current?.abort();
        };
    }, [bridge, refresh, signal]);

    const cancel = () => {
        operation.current?.abort();
        operation.current = null;
        setChoice(undefined);
        setKeyChoice(undefined);
        setError("");
        setBusy(false);
    };
    const run = async (task: (current: AbortSignal) => Promise<void>) => {
        operation.current?.abort();
        const controller = new AbortController();
        const current = AbortSignal.any([signal, controller.signal]);
        operation.current = controller;
        setError("");
        setBusy(true);
        try { await task(current); }
        catch (cause) { if (!current.aborted) setError(errorCode(cause)); }
        finally { if (!current.aborted && operation.current === controller) setBusy(false); }
    };
    const choose = (group: UseGoodAIGroup, route: UseGoodAIRoute) => {
        if (getUseGoodAIBridgeView() !== bridge) return;
        setSelectedKey("");
        setChoice({ group, route, bridge });
        void run(async (current) => {
            const options = await requestUseGoodAIKeys(group.groupId, route, current);
            if (current.aborted) return;
            setChoice({ group, route, bridge, options });
            if (options.keys.length === 1) setSelectedKey(options.keys[0].keyId);
            if (!options.keys.length) setError("NO_VALID_KEYS");
        });
    };
    const connect = (selected: Choice) => {
        if (getUseGoodAIBridgeView() !== selected.bridge) return;
        const key = { keyId: selectedKey };
        void run(async (current) => {
            await confirmUseGoodAIGroup(selected.group.groupId, selected.route, key, current);
            if (!current.aborted) setChoice(undefined);
        });
    };
    const connectKey = (key: UseGoodAIKeyMetadata) => {
        if (!keySelection || keySelection.value !== key || getUseGoodAIBridgeView() !== keySelection.bridge || !keySelection.bridge.accountId) return;
        const id = useGoodAIChannelId(keySelection.bridge.accountId, key.groupId);
        void run(async (current) => {
            await confirmUseGoodAIKey(key, current);
            if (!current.aborted) onConnected(id);
        });
    };
    const retry = () => {
        if (bridge.status === "ready") setRefresh((value) => value + 1);
        else retryUseGoodAIBridge();
    };
    const connected = (id: string) => bridge.accountId && channels.some((channel) => channel.id === useGoodAIChannelId(bridge.accountId!, id));
    const visible = groups?.filter((group) => group.groupName.toLowerCase().includes(query.trim().toLowerCase()));
    const visibleKeys = keys?.filter((key) => `${key.name} ${key.groupName}`.toLowerCase().includes(query.trim().toLowerCase()));

    return <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-4" aria-labelledby="usegoodai-groups-title">
        <h2 id="usegoodai-groups-title" className="text-sm font-semibold">{keyChoice ? "确认连接密钥" : choice?.group.groupName ?? (keys ? "连接主站密钥" : "连接主站")}</h2>
        {bridge.status !== "ready" ? <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
            <p role="status">{bridge.status === "waiting" ? "正在等待主站回应…" : useGoodAIErrorText(
                bridge.status === "login" ? "LOGIN_REQUIRED" : bridge.status === "storage_failed" ? "STORAGE_FAILED" : "HOST_UNAVAILABLE",
            )}</p>
            <Button type="button" variant="outline" size="sm" onClick={retry}>重试</Button>
        </div> : keyChoice ? <div className="space-y-4">
            <div className="space-y-2 rounded-md border border-border p-4">
                <p className="break-all text-sm font-medium">{keyChoice.name}</p>
                <p className="text-xs text-muted-foreground">{keyChoice.groupName}</p>
                <p className="font-mono text-xs text-muted-foreground">{keyChoice.maskedKey}</p>
            </div>
            <p className="text-xs text-muted-foreground">连接后可在画布中选择此密钥支持的模型。</p>
            {error && <p role="alert" className="text-sm text-destructive">{useGoodAIErrorText(error)}</p>}
            <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" disabled={busy} onClick={() => connectKey(keyChoice)}>{busy ? "正在连接…" : error === "HOST_UNAVAILABLE" ? "重试" : "确认连接"}</Button>
                <Button type="button" variant="outline" size="sm" onClick={cancel}>取消</Button>
            </div>
        </div> : choice ? <>
            <div className="space-y-3">
                <p className="text-sm text-muted-foreground">{`${purposeLabel[choice.route.purpose]}分组`}</p>
                {!choice.options && !error && <p role="status" className="text-sm text-muted-foreground">正在读取可用密钥…</p>}
                {choice.options?.keys.length ? <fieldset className="space-y-2">
                    <legend className="mb-2 text-sm">选择密钥</legend>
                    {choice.options.keys.map((key) => <label key={key.keyId} className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm">
                        <input type="radio" name="usegoodai-key" value={key.keyId} checked={selectedKey === key.keyId}
                            disabled={busy} onChange={() => setSelectedKey(key.keyId)} />
                        <span className="min-w-0 break-all">{key.name}</span>
                        {key.createdAt && <time className="ml-auto shrink-0 text-xs text-muted-foreground" dateTime={key.createdAt}>{key.createdAt.slice(0, 10)}</time>}
                    </label>)}
                </fieldset> : null}
                {choice.options?.canCreate && <p className="text-sm">这个分组还没有密钥，请在主站管理密钥。</p>}
                {error && <p role="alert" className="text-sm text-destructive">{useGoodAIErrorText(error)}</p>}
                <div className="flex flex-wrap items-center gap-2">
                    {choice.options && choice.options.keys.length > 0 &&
                        <Button type="button" size="sm" disabled={busy || !selectedKey} onClick={() => connect(choice)}>
                            {busy ? "正在连接…" : error === "HOST_UNAVAILABLE" ? "重试" : "确认连接"}
                        </Button>}
                    {!choice.options && error === "HOST_UNAVAILABLE" &&
                        <Button type="button" size="sm" onClick={() => choose(choice.group, choice.route)}>重试</Button>}
                    <Button type="button" variant="outline" size="sm" onClick={cancel}>{busy ? "取消" : "返回分组列表"}</Button>
                </div>
            </div>
        </> : <>
            <p className="text-xs text-muted-foreground">主站账号 {bridge.accountId}</p>
            {(keys?.length || groups?.length) ? <Input value={query} onChange={(event) => setQuery(event.target.value)}
                className="max-w-sm" aria-label={keys ? "搜索密钥或分组" : "搜索主站分组"} placeholder={keys ? "搜索密钥或分组" : "搜索主站分组"} /> : null}
            {error ? <div className="flex flex-wrap items-center gap-3 text-sm">
                <p role="alert" className="text-destructive">{useGoodAIErrorText(error)}</p>
                <Button type="button" variant="outline" size="sm" onClick={retry}>重试</Button>
            </div> : visibleKeys ? visibleKeys.length ? <ul className="divide-y divide-border">
                    {visibleKeys.map((key) => <li key={key.keyId} className="flex items-center justify-between gap-3 py-3">
                        <div className="min-w-0 space-y-1">
                            <p className="break-all text-sm font-medium">{key.name}</p>
                            <p className="break-all text-xs text-muted-foreground">{key.groupName}</p>
                            <p className="font-mono text-xs text-muted-foreground">{key.maskedKey}</p>
                        </div>
                        <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={() => {
                            if (directorySnapshot?.bridge !== getUseGoodAIBridgeView()) return;
                            setError(""); setKeyChoice({ value: key, bridge });
                        }}>连接</Button>
                    </li>)}
                </ul> : <p className="text-sm text-muted-foreground">{query ? "没有匹配的密钥。" : "当前账号没有可用密钥。"}</p>
                : !visible ? <p role="status" className="text-sm text-muted-foreground">正在读取主站密钥…</p>
                : visible.length === 0 ? <p className="text-sm text-muted-foreground">{query ? "没有匹配的分组。" : "当前账号没有可用分组。"}</p>
                : <ul className="divide-y divide-border">
                    {visible.map((group) => <li key={group.groupId} className="flex flex-wrap items-center justify-between gap-3 py-3">
                        <div className="min-w-0">
                            <p className="break-all text-sm font-medium">{group.groupName}</p>
                            <p className="text-xs text-muted-foreground">#{group.groupId} · {connected(group.groupId) ? "已连接" : stateLabel[group.state]}</p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                            {group.routes.filter((route) => route.purpose === "image" || (group.state === "qualified" && route.protocol === "responses")).map((route) => <Button key={`${route.purpose}:${route.protocol}:${route.modelId ?? ""}`} type="button" variant="outline" size="sm"
                                onClick={() => choose(group, route)}>{connected(group.groupId) ? "重新连接" : "连接"}{purposeLabel[route.purpose]}</Button>)}
                        </div>
                    </li>)}
                </ul>}
        </>}
    </section>;
}
