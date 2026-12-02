import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { chromium } from "playwright";
import { Workbench } from "../src/application/workbench.mjs";
import { startLoopbackServer } from "../src/extension/loopback-server.mjs";
import { BuilderNative } from "../tests/fixtures/builder-native.mjs";

const root = await mkdtemp(path.join(os.tmpdir(), "dax-close-all-browser-"));
const native = new BuilderNative();
const wb = new Workbench({ id: "close-all-browser", native, artifactsRoot: root });
let browser, server;
const errors = [], actions = [], geometry = [];
try {
    await wb.initialize();
    await wb.action("document.create");
    await wb.mutate(next => {
        next.closedDocuments = Array.from({ length: 20 }, (_, i) => ({
            ...structuredClone(next.documents[0]), id: `old-${i}`, title: `Synthetic recoverable draft ${i}`,
        }));
    });
    const originalOpen = structuredClone(wb.state.documents), originalClosed = structuredClone(wb.state.closedDocuments);
    server = await startLoopbackServer({ workbench: wb, assetsRoot: path.resolve("dist") });
    browser = await chromium.launch({ channel: "msedge", headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        assert.equal(url.origin, server.origin, "No outbound requests.");
        if (url.pathname === "/api/action") {
            const action = route.request().postDataJSON()?.action;
            actions.push(action);
            assert.ok(!["query.run", "builder.run", "agent.enable", "agent.results.enable"].includes(action), "Never run queries or change grants.");
        }
        await route.continue();
    });
    await page.goto(server.url);
    const closeAll = page.getByRole("button", { name: "Close all tabs", exact: true });
    await closeAll.waitFor();
    assert.equal(await closeAll.isEnabled(), true);
    const dialog = page.getByRole("dialog", { name: "Recoverable tabs are full" });
    await closeAll.click();
    await dialog.waitFor();
    assert.deepEqual(await dialog.locator("li").allTextContents(), ["Synthetic recoverable draft 0", "Synthetic recoverable draft 1"]);
    assert.equal(await dialog.getByRole("button", { name: "Cancel", exact: true }).evaluate(node => node === document.activeElement), true);
    const actionCount = actions.length;
    await page.keyboard.press("Control+Alt+n");
    await page.keyboard.press("Control+Enter");
    assert.deepEqual(wb.state.documents, originalOpen);
    assert.equal(actions.length, actionCount, "Background shortcuts must not run while confirming.");
    for (const theme of ["light", "dark"]) {
        await wb.action("appearance.update", { themeMode: theme });
        await page.waitForFunction(mode => document.documentElement.dataset.workbenchTheme === mode, theme);
        for (const width of [1440, 390]) {
            await page.setViewportSize({ width, height: 1000 });
            const bounds = await dialog.boundingBox();
            assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
            for (const button of await dialog.getByRole("button").all()) {
                const box = await button.boundingBox();
                assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= 1000);
            }
            geometry.push({ theme, width, dialogWidth: bounds.width });
        }
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(wb.state.closedDocuments, originalClosed);
    assert.deepEqual(wb.state.documents, originalOpen);
    await closeAll.click(); await dialog.waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(wb.state.closedDocuments, originalClosed);
    await closeAll.click(); await dialog.waitFor();
    await wb.mutate(next => { [next.closedDocuments[0], next.closedDocuments[1]] = [next.closedDocuments[1], next.closedDocuments[0]]; });
    await dialog.getByRole("button", { name: "Discard oldest and close all", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Recoverable tabs changed" }).waitFor();
    assert.deepEqual(wb.state.documents, originalOpen);
    assert.equal(wb.state.closedDocuments.length, 20);
    await closeAll.click(); await dialog.waitFor();
    assert.deepEqual(await dialog.locator("li").allTextContents(), ["Synthetic recoverable draft 1", "Synthetic recoverable draft 0"]);
    await dialog.getByRole("button", { name: "Discard oldest and close all", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "2 oldest recoverable drafts were discarded" }).waitFor();
    assert.equal(wb.state.documents.length, 1);
    assert.equal(wb.activeDocument().query, "");
    assert.deepEqual(wb.state.closedDocuments, [...originalClosed.slice(2), ...originalOpen]);
    assert.equal(native.executions.length, 0);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ synthetic: true, checks: ["Overflow enabled", "Named confirmation and cancel/Escape", "Modal shortcut isolation", "Stale confirmation rejected and retry succeeds", "Only confirmed drafts discarded"], geometry, errors }, null, 2));
} finally {
    await browser?.close();
    await server?.close();
    await wb.close();
    await rm(root, { recursive: true, force: true });
}
