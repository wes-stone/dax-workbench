import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { chromium } from "playwright";
import { unzipSync, strFromU8 } from "fflate";
import { parse } from "yaml";
import { NativeClient } from "../src/extension/native-client.mjs";
import { Workbench } from "../src/application/workbench.mjs";
import { startLoopbackServer } from "../src/extension/loopback-server.mjs";

const root = await mkdtemp(path.join(os.tmpdir(), "connection-export-browser-"));
const sender = new NativeClient({ root: path.resolve("."), artifactsRoot: path.join(root, "sender") });
const recipient = new NativeClient({ root: path.resolve("."), artifactsRoot: path.join(root, "recipient") });
let wb, server, browser, pending, fail = false;
const calls = [], errors = [], checks = [], geometry = [];
const request = sender.request.bind(sender);
sender.request = async (method, payload) => {
    calls.push(method);
    assert.ok(!method.startsWith("query."), "No model queries are allowed.");
    if (method === "schema.get") assert.equal(payload.connectionId, "demo:contoso");
    if (method === "connections.export") {
        if (pending) await pending;
        if (fail) throw Object.assign(new Error("Synthetic export failure. Refresh the preview to retry."), { code: "EXPORT_FIXTURE" });
    }
    return request(method, payload);
};
try {
    await sender.start();
    for (const item of [
        { name: "Windows fixture", kind: "windows-msolap", connectionString: "Provider=MSOLAP;Data Source=powerbi://api.powerbi.com/v1.0/myorg/Fixture;Initial Catalog=PrivateModel;Password=OMIT_PASSWORD;User ID=OMIT_USER" },
        { name: "REST fixture", kind: "powerbi-rest", authMode: "azure-cli", workspaceId: "aaaaaaaa-1111-2222-3333-444444444444", datasetId: "bbbbbbbb-1111-2222-3333-444444444444" },
        { name: "Unselected fixture", connectionString: "Data Source=unselected.invalid;Initial Catalog=DO_NOT_EXPORT" },
    ]) await sender.request("connection.add", item);
    wb = new Workbench({ id: "export-browser", native: sender, artifactsRoot: path.join(root, "sender") });
    await wb.initialize();
    const before = structuredClone(wb.state.documents), grants = [wb.state.agentReadEnabled, wb.state.agentResultsEnabled];
    server = await startLoopbackServer({ workbench: wb, assetsRoot: path.resolve("dist") });
    browser = await chromium.launch({ channel: "msedge", headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce", acceptDownloads: true });
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        assert.equal(url.origin, server.origin, "No outbound requests.");
        if (url.pathname === "/api/action") {
            const action = route.request().postDataJSON()?.action;
            assert.ok(!["query.run", "builder.run", "agent.enable", "agent.results.enable", "selection.set"].includes(action));
        }
        await route.continue();
    });
    await page.goto(server.url);
    await page.getByRole("tab", { name: "Connection settings", exact: true }).click();
    const panel = page.getByRole("tabpanel", { name: "Connection settings", exact: true });
    await panel.getByRole("button", { name: "Export connections", exact: true }).click();
    const pane = panel.getByRole("region", { name: "Export connections", exact: true });
    const preview = pane.getByRole("button", { name: "Preview export", exact: true });
    const download = pane.getByRole("button", { name: "Download ZIP", exact: true });
    assert.equal(await preview.isDisabled(), true);
    assert.equal(await download.isDisabled(), true);
    assert.equal(await pane.getByRole("checkbox", { name: /Contoso/ }).isDisabled(), true);
    assert.equal(await pane.locator("input:checked").count(), 0);
    await pane.getByRole("searchbox").fill("Windows");
    await pane.getByRole("button", { name: "Select visible" }).click();
    assert.equal(await pane.locator("input:checked").count(), 1);
    await pane.getByRole("searchbox").fill("");
    await pane.getByRole("checkbox", { name: /^REST fixture/ }).check();
    assert.equal(await pane.getByRole("checkbox", { name: /^Unselected fixture/ }).isChecked(), false);
    await page.getByRole("tab", { name: "Queries", exact: true }).click();
    await page.getByRole("tab", { name: "Connection settings", exact: true }).click();
    assert.equal(await pane.locator("input:checked").count(), 2);
    checks.push("None preselected; search/select visible, individual choices and navigation persistence.");

    let release;
    pending = new Promise(resolve => { release = resolve; });
    const nativeCall = page.waitForRequest(req => req.url().endsWith("/api/action") && req.postDataJSON()?.action === "connections.export.prepare");
    await preview.click(); await nativeCall;
    assert.equal(await pane.getByRole("checkbox", { name: /^Windows fixture/ }).isDisabled(), true);
    assert.equal(await panel.getByRole("button", { name: "Import bundle", exact: true }).isDisabled(), true);
    assert.equal(await panel.getByRole("button", { name: "Discover Power BI Desktop" }).isDisabled(), true);
    release(); pending = undefined;
    const heading = pane.getByRole("heading", { name: "Review connection files", exact: true });
    await heading.waitFor();
    assert.equal(await heading.evaluate(node => node === document.activeElement), true);
    const code = pane.locator("pre"), select = pane.getByLabel("Review connection file", { exact: true });
    await select.selectOption("connection-1.yaml");
    assert.match(await code.innerText(), /Windows fixture/);
    await select.selectOption("connection-2.yaml");
    assert.match(await code.innerText(), /REST fixture/);
    assert.doesNotMatch(await code.innerText(), /OMIT_PASSWORD|OMIT_USER|DO_NOT_EXPORT/);
    const downloading = page.waitForEvent("download"); await download.click();
    const downloaded = await downloading;
    assert.equal(downloaded.suggestedFilename(), "dax-workbench-connections.zip");
    const files = unzipSync(await readFile(await downloaded.path()));
    assert.deepEqual(Object.keys(files), ["README.md", "connection-1.yaml", "connection-2.yaml"]);
    const directory = path.join(root, "extracted"); await mkdir(directory);
    for (const [name, content] of Object.entries(files)) {
        assert.doesNotMatch(strFromU8(content), /OMIT_PASSWORD|OMIT_USER|DO_NOT_EXPORT|unselected.invalid/);
        await writeFile(path.join(directory, name), content);
    }
    await recipient.start();
    const imported = (await recipient.request("connections.import", { directory })).connections.filter(item => item.id !== "demo:contoso");
    assert.deepEqual(imported.map(item => [item.name, item.kind]).sort(), [["REST fixture", "powerbi-rest"], ["Windows fixture", "windows-msolap"]]);
    assert.equal(parse(strFromU8(files["connection-1.yaml"])).auth_mode, "connection-string");
    checks.push("Busy controls, keyboard focus, exact ZIP contents and clean native import verified.");

    await pane.getByRole("checkbox", { name: /^REST fixture/ }).uncheck();
    assert.equal(await download.isDisabled(), true);
    assert.equal(await heading.count(), 0);
    fail = true; await preview.click();
    await pane.getByRole("alert").filter({ hasText: "Synthetic export failure" }).waitFor();
    fail = false; await preview.click(); await heading.waitFor();
    await wb.mutate(next => { next.connections.find(item => item.name === "Windows fixture").name = "Renamed fixture"; });
    await pane.getByRole("alert").filter({ hasText: "Connection profiles changed" }).waitFor();
    assert.equal(await download.isDisabled(), true);
    await pane.getByRole("button", { name: "Refresh preview" }).click();
    await page.waitForFunction(() => !document.querySelector(".connection-export-actions button:last-child")?.disabled);
    checks.push("Selection invalidates preview; errors are actionable; stale registry requires a new preview.");

    for (const theme of ["light", "dark"]) {
        await wb.action("appearance.update", { themeMode: theme });
        await page.waitForFunction(mode => document.documentElement.dataset.workbenchTheme === mode, theme);
        for (const width of [1440, 390]) {
            await page.setViewportSize({ width, height: 1000 });
            for (const control of await panel.locator(".connections-heading button, .connection-export input, .connection-export select, .connection-export button, .connection-export pre").all()) {
                if (!await control.isVisible()) continue;
                const box = await control.boundingBox();
                assert.ok(box && box.x >= 0 && box.x + box.width <= width, "Export controls must fit horizontally.");
            }
            const size = await page.evaluate(() => ({ viewport: innerWidth, page: document.documentElement.scrollWidth }));
            assert.ok(size.page <= size.viewport + 1);
            await download.scrollIntoViewIfNeeded();
            const box = await download.boundingBox();
            assert.ok(box.y >= 0 && box.y + box.height <= 1000, "Download must remain reachable by scrolling.");
            geometry.push({ theme, ...size });
        }
    }
    checks.push("Light/dark and wide/narrow layouts fit; download remains reachable. No screenshots captured.");
    assert.deepEqual(wb.state.documents, before);
    assert.deepEqual([wb.state.agentReadEnabled, wb.state.agentResultsEnabled], grants);
    assert.deepEqual(errors, []);
    assert.equal(calls.some(method => method.startsWith("query.")), false);
    console.log(JSON.stringify({ synthetic: true, checks, geometry, errors }, null, 2));
} finally {
    await browser?.close(); await server?.close(); await wb?.close();
    await sender.close(); await recipient.close();
    await rm(root, { recursive: true, force: true });
}
