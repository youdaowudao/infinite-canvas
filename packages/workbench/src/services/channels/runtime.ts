import type { ModelChannel, ModelGroup, ModelListFormat, VideoRelaySpec } from "@infinite-canvas/shared/channels";

export interface ChannelAdapter {
    load(): Promise<ModelChannel[] | null>;
    save(channels: ModelChannel[]): Promise<ModelChannel[]>;
    listModels(channel: ModelChannel, group: ModelGroup, format: ModelListFormat, signal?: AbortSignal, onVideoModels?: (models: ReadonlyMap<string, VideoRelaySpec>) => void, requireValidList?: boolean): Promise<string[]>;
}

export let channels: ChannelAdapter;

export function initializeChannels(adapter: ChannelAdapter) {
    if (channels) throw new Error("CHANNELS_ALREADY_INITIALIZED");
    channels = adapter;
}
