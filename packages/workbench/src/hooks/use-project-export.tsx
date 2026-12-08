import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { CanvasDialog } from "@workbench/components/canvas/canvas-dialog";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { exportCanvasProjects } from "@workbench/lib/canvas/canvas-export";
import { externalCanvasMedia } from "@workbench/lib/canvas/work-archive";
import type { ReadonlySnapshot } from "@infinite-canvas/plugin-sdk/readonly-snapshot";
import type { CanvasProject } from "@workbench/stores/canvas/use-canvas-store";

type ExportRequest = {
    projects: readonly ReadonlySnapshot<CanvasProject>[];
    fileName: string;
    controller: AbortController;
    signal: AbortSignal;
    external: ReturnType<typeof externalCanvasMedia>;
    sending: boolean;
};

export function useProjectExport() {
    const current = useRef<ExportRequest | null>(null);
    const [request, setRequest] = useState<ExportRequest | null>(null);
    const [includeChats, setIncludeChats] = useState(false);
    const [busy, setBusy] = useState(false);
    useLayoutEffect(() => () => {
        current.current?.controller.abort();
        current.current = null;
    }, []);

    const exportProjects = useCallback((projects: readonly ReadonlySnapshot<CanvasProject>[], fileName: string, origin?: AbortSignal) => {
        if (!projects.length || origin?.aborted) return;
        current.current?.controller.abort();
        const controller = new AbortController();
        const signal = origin ? AbortSignal.any([controller.signal, origin]) : controller.signal;
        const next = { projects, fileName, controller, signal, external: externalCanvasMedia(projects), sending: false };
        current.current = next;
        setIncludeChats(false);
        setBusy(false);
        setRequest(next);
    }, []);

    const close = () => {
        current.current?.controller.abort();
        current.current = null;
        setRequest(null);
    };

    const confirm = async () => {
        const operation = current.current;
        if (!operation || operation.sending || operation.signal.aborted) return;
        operation.sending = true;
        setBusy(true);
        try {
            await exportCanvasProjects(operation.projects, operation.fileName, operation.signal, includeChats);
            if (current.current !== operation || operation.signal.aborted) return;
            close();
            toast.success(operation.external.length ? "已导出，所列外链素材仅保存链接。" : "已导出画布。", workbenchMessageOptions.success);
        } catch (error) {
            if (current.current !== operation || operation.signal.aborted) return;
            console.error("[canvas] project export", error);
            toast.error("导出失败，请确认素材原件可读取后重试。", workbenchMessageOptions.error);
        } finally {
            operation.sending = false;
            if (current.current === operation) setBusy(false);
        }
    };

    const dialog = request && !request.signal.aborted ? (
        <CanvasDialog title="导出画布" width={500} open onClose={close}>
            <label className="mb-1 flex items-center gap-2 text-sm font-medium">
                <input type="checkbox" checked={includeChats} disabled={busy} onChange={(event) => setIncludeChats(event.target.checked)} />
                包含助手聊天记录和附件
            </label>
            <p className="pl-5 text-xs text-muted-foreground">勾选后，作品包包含相关会话、模型上下文和聊天附件。</p>
            {request.external.length > 0 && (
                <div className="mt-4 rounded-md border px-3 py-2 text-sm">
                    <p className="font-medium">以下节点的部分素材只导出链接</p>
                    <p className="mt-1 text-xs text-muted-foreground">链接失效后，无法从作品包恢复这些原件。</p>
                    <ul className="mt-2 max-h-36 list-disc space-y-1 overflow-auto pl-5 text-xs">
                        {request.external.map(({ id, project, node }) => <li key={id} className="break-words">{project} / {node}</li>)}
                    </ul>
                </div>
            )}
            <footer className="mt-5 flex justify-end gap-2">
                <Button data-cancel type="button" variant="outline" onClick={close}>取消</Button>
                <Button type="button" disabled={busy} onClick={() => void confirm()}>{busy ? "正在导出…" : "导出 ZIP"}</Button>
            </footer>
        </CanvasDialog>
    ) : null;
    return { exportProjects, dialog };
}
