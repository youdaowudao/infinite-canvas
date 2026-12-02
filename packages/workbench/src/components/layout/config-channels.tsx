import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Plus, Trash2 } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { toast } from "sonner";
import type { ChannelModel, ModelChannel } from "@infinite-canvas/shared/channels";
import { isUseGoodAIManagedId, USEGOODAI_API_URL } from "@workbench/constant/usegoodai";
import { network } from "@workbench/services/network/runtime";
import { disconnectUseGoodAI, selectUseGoodAIGroup, selectUseGoodAIModelScript } from "@workbench/services/channels/usegoodai";
import { getUseGoodAIBridgeView, openUseGoodAIBridge, subscribeUseGoodAIBridge } from "@workbench/services/channels/usegoodai-bridge";
import { openUseGoodAIImport } from "@workbench/services/channels/usegoodai-import";
import { createModelChannel, createModelGroup, decodeGroupModel, normalizeChannelModels, updateChannels, useConfigStore } from "@workbench/stores/use-config-store";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { ModelPicker } from "@workbench/components/model-picker";
import { listCallScripts } from "@workbench/stores/use-call-script-store";
import { ModelCallSelectModal } from "./model-call-select-modal";
import { ChannelEditorPanel } from "./channel-editor-panel";
import { ChannelRemoveConfirmation } from "./channel-remove-confirmation";
import { UseGoodAIGroupDirectory } from "./usegoodai-group-directory";
import styles from "./app-config-modal.module.css";
import "./config-network.css";

export function ConfigChannels({ signal }: { signal: AbortSignal }) {
    const config = useConfigStore((state) => state.config);
    const requestedSelection = useConfigStore((state) => state.configSelection);
    const [groupsOpen, setShowGroups] = useState(false);
    const [callTarget, setCallTarget] = useState<{ channelId: string; model: ChannelModel; trigger: HTMLButtonElement } | null>(null);
    const isWeb = network.kind === "browser";
    const bridge = useSyncExternalStore(subscribeUseGoodAIBridge, getUseGoodAIBridgeView);
    const canBrowseGroups = bridge.status !== "unavailable";
    const showGroups = canBrowseGroups && groupsOpen;
    useEffect(() => { if (isWeb && !signal.aborted) openUseGoodAIBridge(); }, [isWeb, signal]);
    const managed = (id: string) => isWeb && isUseGoodAIManagedId(id);
    const channelLabel = (channel: ModelChannel) => managed(channel.id) ? channel.groups[0]?.name || "已连接分组" : channel.name;
    const channels = isWeb ? config.channels.filter((channel) =>
        channel.id !== "default" || channel.name !== "默认渠道" || channel.groups.length > 0) : config.channels;
    const selectedChannel = channels.find((channel) => channel.id === requestedSelection.channelId) ??
        channels.find((channel) => managed(channel.id)) ?? channels[0];
    useEffect(() => { setCallTarget(null); }, [selectedChannel?.id]);
    const useOfSelectedChannel = [
        { model: config.imageModel, label: "画图" },
        { model: config.textModel, label: "文本" },
        { model: config.videoModel, label: "视频" },
        { model: config.audioModel, label: "音频" },
    ].filter(({ model }) => selectedChannel && decodeGroupModel(model)?.groupId === selectedChannel.id)
        .map(({ label }) => label).join("、");
    const connectionLabel = canBrowseGroups ? "连接主站" : "从主站导入";
    const groupId = selectedChannel?.groups.find((group) => group.id === requestedSelection.groupId)?.id ?? selectedChannel?.groups[0]?.id;
    // 等当前渠道有了模型再显示分组和模型管理。
    const newChannel = Boolean(selectedChannel && !selectedChannel.groups.some((group) => group.models.length));
    const saveChannels = (next: ModelChannel[]) => {
        if (signal.aborted) return;
        void updateChannels(next).catch(() => {
            if (!signal.aborted) toast.error("渠道尚未保存，请检查连接后重新修改，或刷新后重试。", { ...workbenchMessageOptions.error, id: "channel-save" });
        });
    };
    const updateChannel = (channel: ModelChannel) => {
        const next = { ...channel, groups: channel.groups.map((group) => ({ ...group, models: normalizeChannelModels(group.models) })) };
        saveChannels(useConfigStore.getState().config.channels.map((item) => item.id === channel.id ? next : item));
    };
    const connectGroup = () => {
        if (getUseGoodAIBridgeView().status === "unavailable") openUseGoodAIImport();
        else setShowGroups(true);
    };
    const addChannel = () => {
        const channel = createModelChannel({ name: `渠道 ${channels.length + 1}` });
        saveChannels([...config.channels, channel]);
        setShowGroups(false);
        useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: channel.groups[0]?.id } });
    };
    const addGroup = (channel: ModelChannel) => {
        const group = createModelGroup({ name: `分组 ${channel.groups.length + 1}` });
        updateChannel({ ...channel, groups: [...channel.groups, group] });
        useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: group.id } });
    };
    const deleteChannel = (id: string) => {
        if (!isWeb && channels.length <= 1 && channels.some((channel) => channel.id === id)) {
            toast.warning("至少保留一个渠道", workbenchMessageOptions.warning);
            return;
        }
        saveChannels(config.channels.filter((channel) => channel.id !== id));
        if (selectedChannel?.id === id) useConfigStore.setState({ configSelection: { tab: "builtin:channels" } });
    };
    const deleteGroup = (channel: ModelChannel, id: string) => {
        const groups = channel.groups.filter((group) => group.id !== id);
        updateChannel({ ...channel, groups });
        if (selectedChannel?.id === channel.id && groupId === id) useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: groups[0]?.id } });
    };

    const chooseChannel = (id: string) => {
        setShowGroups(false);
        useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: id, groupId: useConfigStore.getState().config.channels.find((channel) => channel.id === id)?.groups[0]?.id } });
    };
    const chooseGroup = (id: string) => useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: selectedChannel!.id, groupId: id } });
    return <div className={`${styles.channels} flex min-h-0 flex-1 flex-col`}>
        <div data-channel-navigation className="settings-network generation-workspace-controls shrink-0 border-b border-(--channel-line) p-3 lg:hidden">
            <div className="mb-2 flex items-center justify-between text-xs">
                <span>渠道</span>
                <div className="flex items-center gap-2">
                    {isWeb && <Button type="button" variant="ghost" size="xs" aria-current={showGroups || undefined} onClick={connectGroup}>{connectionLabel}</Button>}
                    <Button type="button" variant="ghost" size="xs" className="w-6 px-0!" aria-label="新增渠道" onClick={addChannel}><Plus aria-hidden className="size-3.5" /></Button>
                </div>
            </div>
            <div className="flex items-center gap-2">
                <Select value={showGroups ? "" : selectedChannel?.id} onValueChange={chooseChannel} disabled={isWeb && !channels.length}>
                    <SelectTrigger aria-label="选择渠道" className={styles.channelSelect}><SelectValue placeholder="选择渠道" /></SelectTrigger>
                    <SelectContent>{channels.map((channel) => <SelectItem key={channel.id} value={channel.id}>{channelLabel(channel)}</SelectItem>)}</SelectContent>
                </Select>
                {selectedChannel && !managed(selectedChannel.id) && <RemoveNavigationItem key={selectedChannel.id} title="删除渠道" label={`删除渠道 ${selectedChannel.name}`} question={`删除渠道「${selectedChannel.name}」及全部分组？`} onConfirm={() => deleteChannel(selectedChannel.id)} />}
            </div>
        </div>
        <div className="flex min-h-0 flex-1">
            <div data-channel-navigation className="settings-network generation-workspace-controls hidden w-44 shrink-0 flex-col border-r border-(--channel-line) lg:flex">
                <div className="flex h-14 shrink-0 items-center justify-between px-4">
                    <h2 className="m-0 text-sm font-semibold">渠道</h2>
                    <Button type="button" variant="ghost" size="xs" className="w-6 px-0!" aria-label="新增渠道" title="新增渠道" onClick={addChannel}><Plus aria-hidden className="size-4" /></Button>
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-2 pb-3">
                    {isWeb && <Button type="button" variant={showGroups ? "secondary" : "ghost"} size="sm" className="w-full justify-start" aria-current={showGroups || undefined} onClick={connectGroup}><Plus aria-hidden className="size-4" />{connectionLabel}</Button>}
                    {channels.map((channel) => <div key={channel.id} className={styles.channelOption} data-active={!showGroups && selectedChannel?.id === channel.id}>
                        <button type="button" className={`${styles.channelName} cursor-pointer py-2 text-left text-sm font-medium`} aria-current={!showGroups && selectedChannel?.id === channel.id} title={channelLabel(channel)} onClick={() => chooseChannel(channel.id)}>{channelLabel(channel)}</button>
                        {!managed(channel.id) && <RemoveNavigationItem compact title="删除渠道" label={`删除渠道 ${channel.name}`} question={`删除渠道「${channel.name}」及全部分组？`} onConfirm={() => deleteChannel(channel.id)} />}
                    </div>)}
                </div>
            </div>
            {isWeb && showGroups ? <UseGoodAIGroupDirectory signal={signal} onConnected={chooseChannel} /> : selectedChannel && managed(selectedChannel.id) ? <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                            <h2 className="text-sm font-semibold">{channelLabel(selectedChannel)}</h2>
                            <p className="break-all text-xs text-muted-foreground">{USEGOODAI_API_URL}</p>
                        </div>
                        <ChannelRemoveConfirmation question={`断开「${channelLabel(selectedChannel)}」？${useOfSelectedChannel ?
                            `当前的${useOfSelectedChannel}选择将停用。` : "此分组中的模型将暂停在画布使用。"}`}
                            onConfirm={() => disconnectUseGoodAI(selectedChannel.id).catch(() => {
                                toast.error("暂时无法断开连接，请重试。", workbenchMessageOptions.error);
                            })}>
                            <Button type="button" variant="outline" size="sm">断开连接</Button>
                        </ChannelRemoveConfirmation>
                    </div>
                    <div className="flex flex-wrap gap-2">
                        {selectedChannel.groups[0]?.models.some((model) => model.capability === "image") &&
                            <Button type="button" variant="outline" size="sm" disabled={decodeGroupModel(config.imageModel)?.groupId === selectedChannel.id}
                                onClick={() => void selectUseGoodAIGroup(selectedChannel.id, "image").catch(() => {
                                    toast.error("分组选择未保存，请重试。", workbenchMessageOptions.error);
                                })}>{decodeGroupModel(config.imageModel)?.groupId === selectedChannel.id ? "当前画图分组" : "设为默认画图分组"}</Button>}
                        {selectedChannel.groups[0]?.models.some((model) => model.capability === "text") &&
                            <ModelPicker config={{ ...config, channels: [selectedChannel] }} capability="text" placeholder="选择文本模型"
                                value={config.textModel} onChange={(model) => void selectUseGoodAIGroup(selectedChannel.id, "text", decodeGroupModel(model)?.model)
                                    .catch(() => toast.error("模型选择未保存，请重试。", workbenchMessageOptions.error))} />}
                    </div>
                    {selectedChannel.groups.map((group) => <section key={group.id} className="space-y-2">
                        <ul className="space-y-2 text-sm" aria-label={group.name}>
                            {group.models.map((model) => <li key={model.name} className="flex items-center justify-between gap-2">
                                <span className="min-w-0 break-all">{model.name}</span>
                                {model.capability === "text" && <Button type="button" variant="ghost" size="xs" className="shrink-0" aria-label={`${model.name} 选择调用方式`}
                                    onClick={(event) => setCallTarget({ channelId: selectedChannel.id, model, trigger: event.currentTarget })}>
                                    {listCallScripts().find((script) => script.id === model.scriptId)?.name ?? "选择调用方式"}
                                </Button>}
                            </li>)}
                        </ul>
                    </section>)}
                {callTarget && callTarget.channelId === selectedChannel.id && <ModelCallSelectModal model={callTarget.model} trigger={callTarget.trigger} lockCapability
                    onSelect={(model) => void selectUseGoodAIModelScript(callTarget.channelId, model).catch(() => toast.error("调用方式未保存，请重试。", workbenchMessageOptions.error))}
                    onClose={() => setCallTarget(null)} />}
            </div> : <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                {selectedChannel ? <div className="settings-network generation-workspace-controls shrink-0 border-b border-(--channel-line) p-4">
                    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                        <label className="grid min-w-0 gap-1.5 text-xs font-medium">渠道名称<Input className="settings-network-field text-sm! font-normal!" value={selectedChannel.name} onChange={(event) => updateChannel({ ...selectedChannel, name: event.target.value })} /></label>
                        <label className="grid min-w-0 gap-1.5 text-xs font-medium">服务地址<Input className="settings-network-field text-sm! font-normal!" value={isWeb ? USEGOODAI_API_URL : selectedChannel.baseUrl} readOnly={isWeb} onChange={(event) => updateChannel({ ...selectedChannel, baseUrl: event.target.value })} placeholder="https://api.example.com" /></label>
                    </div>
                </div> : null}
                {!newChannel ? <div data-channel-navigation className="settings-network generation-workspace-controls shrink-0 border-b border-(--channel-line) p-3 lg:hidden">
                    <div className="mb-2 flex items-center justify-between text-xs"><span>Key 分组</span><Button type="button" variant="ghost" size="xs" className="w-6 px-0!" aria-label="新增分组" disabled={!selectedChannel} onClick={() => addGroup(selectedChannel!)}><Plus aria-hidden className="size-3.5" /></Button></div>
                    <div className="flex items-center gap-2">
                        <Select value={groupId} onValueChange={chooseGroup} disabled={!selectedChannel}>
                            <SelectTrigger aria-label="选择 Key 分组" className={styles.channelSelect}><SelectValue placeholder="选择分组" /></SelectTrigger>
                            <SelectContent>{(selectedChannel?.groups ?? []).map((group) => <SelectItem key={group.id} value={group.id}>{group.name}</SelectItem>)}</SelectContent>
                        </Select>
                        {selectedChannel && groupId && <RemoveNavigationItem key={groupId} title="删除分组" label="删除当前分组" question="删除此分组及其中的模型？" onConfirm={() => deleteGroup(selectedChannel, groupId)} />}
                    </div>
                </div> : null}
                <div className="flex min-h-0 flex-1">
                    {!newChannel ? <div data-channel-navigation className="settings-network generation-workspace-controls hidden w-40 shrink-0 flex-col border-r border-(--channel-line) lg:flex">
                        <div className="flex h-14 shrink-0 items-center justify-between px-4"><h2 className="m-0 text-sm font-semibold">Key 分组</h2><Button type="button" variant="ghost" size="xs" className="w-6 px-0!" aria-label="新增分组" title="新增分组" disabled={!selectedChannel} onClick={() => addGroup(selectedChannel!)}><Plus aria-hidden className="size-4" /></Button></div>
                        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-2 pb-3">
                            {selectedChannel ? <>
                                {selectedChannel.groups.map((group) => <div key={group.id} className={styles.channelOption} data-active={groupId === group.id}>
                                    <button type="button" className={`${styles.channelName} cursor-pointer py-2 text-left text-sm`} aria-current={groupId === group.id} title={group.name} onClick={() => chooseGroup(group.id)}>{group.name}</button>
                                    <RemoveNavigationItem compact title="删除分组" label={`删除分组 ${group.name}`} question={`删除分组「${group.name}」及其中的模型？`} onConfirm={() => deleteGroup(selectedChannel, group.id)} />
                                </div>)}
                                {!selectedChannel.groups.length ? <p className="px-2 text-xs text-muted-foreground">点击 + 新增分组</p> : null}
                            </> : <p className="px-2 text-xs text-muted-foreground">请先选择渠道</p>}
                        </div>
                    </div> : null}
                    <div className="min-h-0 min-w-0 flex-1">
                        {selectedChannel ? <ChannelEditorPanel key={`${selectedChannel.id}:${groupId ?? ""}`} channel={selectedChannel} groupId={groupId} onChange={updateChannel} newChannel={newChannel} /> : <div className="flex h-full flex-col">
                            <h2 className="m-0 flex h-14 shrink-0 items-center border-b border-(--channel-line) px-4 text-sm font-semibold">模型</h2>
                            <div className="flex flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
                                {isWeb ? `点击「${connectionLabel}」以使用模型。` : "选择渠道和分组，管理模型及调用方式。"}
                            </div>
                        </div>}
                    </div>
                </div>
            </div>}
        </div>
    </div>;
}

function RemoveNavigationItem({ title, label, question, compact, onConfirm }: { title: string; label: string; question: string; compact?: boolean; onConfirm: () => void }) {
    return <ChannelRemoveConfirmation question={question} onConfirm={onConfirm}>
        <Button type="button" variant="ghost" size={compact ? "xs" : "default"} aria-label={label} title={title}
            className={`${styles.channelDelete} ${compact ? "w-6" : "w-8"} px-0!`}><Trash2 aria-hidden className={compact ? "size-3.5" : "size-4"} /></Button>
    </ChannelRemoveConfirmation>;
}
