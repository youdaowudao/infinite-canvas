import { useEffect } from "react";
import { greeting } from "@workbench/lib/greeting";

const links = [["/", "首页"], ["/canvas", "画布"], ["/create", "创作"], ["/assets", "资产"], ["/prompts", "素材"]] as const;

export function StartupBody() {
    const route = location.pathname.split("/")[1];
    const title = route ? links.find(([path]) => path === "/" + route)?.[1] ?? "无限画布" : greeting() + "，今天想要创作什么？";
    return <main className="startup-page" aria-busy="true">
        <div className="startup-body">
            <div className="startup-hero">
                <div className="startup-brand"><img src="/usegoodai-logo.png" width={28} height={28} alt="" />UseGoodAI 无限画布</div>
                <h1>{title}</h1>
                <div className="startup-tabs startup-placeholder" aria-hidden="true" />
            </div>
            <div className="startup-composer" aria-hidden="true"><div className="startup-line" style={{ width: "48%" }} /><div className="startup-line" style={{ width: "26%", marginTop: 92 }} /></div>
            <div aria-hidden="true"><div className="startup-line" style={{ width: 92 }} /><div className="startup-cards"><div className="startup-placeholder" /><div className="startup-placeholder" /><div className="startup-placeholder" /></div></div>
        </div>
    </main>;
}

export function StartupShell({ onMounted }: { onMounted: () => void }) {
    useEffect(onMounted, [onMounted]);
    const path = "/" + location.pathname.split("/")[1];
    return <div id="canvas-startup" data-react-shell>
        <aside className="startup-sidebar">
            <a className="startup-brand" href="/"><img src="/usegoodai-logo.png" width={24} height={24} alt="" />UseGoodAI</a>
            <nav aria-label="主导航">{links.map(([href, label]) => <a key={href} href={href} aria-current={href === path ? "page" : undefined}>{label}</a>)}</nav>
            <div className="startup-recent">创作对话<div className="startup-line" style={{ marginTop: 12, width: "80%" }} /></div>
            <div className="startup-recent">画布<div className="startup-line" style={{ marginTop: 12, width: "65%" }} /></div>
        </aside>
        <div className="startup-content"><header className="startup-top"><a href="/">首页</a></header><StartupBody /></div>
    </div>;
}
