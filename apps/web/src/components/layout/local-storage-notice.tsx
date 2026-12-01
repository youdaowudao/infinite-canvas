import { useEffect, useState } from "react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@infinite-canvas/plugin-sdk/ui/dialog";
import { USEGOODAI_HOME_URL } from "@infinite-canvas/workbench/constant/usegoodai";
import { getModelConfigIssue, useConfigStore } from "@workbench/stores/use-config-store";

const noticeKey = "usegoodai:canvas:local-storage-notice";

export function LocalStorageNotice() {
    const [open, setOpen] = useState(() => {
        try { return localStorage.getItem(noticeKey) !== "1"; }
        catch { return true; }
    });
    const hasParent = window.parent !== window || Boolean(window.opener);
    const hasModels = useConfigStore((state) =>
        state.config.models.some((model) => !getModelConfigIssue(state.config, model)));

    useEffect(() => {
        const sync = (event: StorageEvent) => {
            if (event.key === noticeKey && event.newValue === "1") setOpen(false);
        };
        window.addEventListener("storage", sync);
        return () => window.removeEventListener("storage", sync);
    }, []);

    return <Dialog open={open} onOpenChange={(next) => {
        if (next) return;
        setOpen(false);
        try { localStorage.setItem(noticeKey, "1"); } catch { /* 本次打开仍可继续使用。 */ }
    }}>
        <DialogContent>
            <DialogTitle>作品保存在当前浏览器</DialogTitle>
            <DialogDescription asChild>
                <div className="space-y-2 leading-relaxed">
                    <p>画布、素材、生成记录和 API 配置默认保存在当前浏览器。更换设备或清除站点数据后，原有内容可能无法找回。</p>
                    <p>请用画布菜单的「导出当前画布」备份重要作品。API 配置丢失后，可以从 UseGoodAI 的「无限画布」入口重新连接。</p>
                </div>
            </DialogDescription>
            <DialogFooter>
                {!hasParent && !hasModels && <Button asChild variant="outline"><a href={USEGOODAI_HOME_URL}>返回主站</a></Button>}
                <DialogClose asChild><Button type="button">我知道了</Button></DialogClose>
            </DialogFooter>
        </DialogContent>
    </Dialog>;
}
