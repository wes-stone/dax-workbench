import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { Workbench } from "../src/application/workbench.mjs";
import { BuilderNative } from "./fixtures/builder-native.mjs";

async function fixture(t, closedCount = 20) {
    const root = await mkdtemp(path.join(os.tmpdir(), "dax-close-all-"));
    const native = new BuilderNative();
    const wb = new Workbench({ id: "close-all", native, artifactsRoot: root });
    t.after(async () => { await wb.close(); await rm(root, { recursive: true, force: true }); });
    await wb.initialize();
    await wb.action("document.create");
    await wb.mutate(next => {
        next.closedDocuments = Array.from({ length: closedCount }, (_, index) => ({
            ...structuredClone(next.documents[0]), id: `old-${index}`, title: `Synthetic draft ${index}`,
        }));
    });
    return { wb, native, root };
}
const request = (wb, discardClosedIds) => ({
    documentIds: wb.state.documents.map(doc => doc.id),
    activeDocumentId: wb.state.activeDocumentId,
    ...(discardClosedIds === undefined ? {} : { discardClosedIds }),
});

test("overflow discards only confirmed oldest drafts and persists every newly closed draft", async t => {
    const { wb, native, root } = await fixture(t);
    const active = wb.activeDocument();
    await wb.action("document.update", { id: active.id, revision: active.revision, query: "// Synthetic unsaved work", parameters: { exact: "9007199254740993" } });
    const open = structuredClone(wb.state.documents), closed = structuredClone(wb.state.closedDocuments);
    const library = structuredClone(wb.state.library), artifactsRevision = wb.artifacts.revision;
    const grants = [wb.state.agentReadEnabled, wb.state.agentResultsEnabled];
    assert.deepEqual(await wb.action("document.closeAll", request(wb, ["old-0", "old-1"])), { closedCount: 2, discardedCount: 2 });
    const retained = [...closed.slice(2), ...open];
    assert.deepEqual(wb.state.closedDocuments, retained);
    assert.equal(wb.state.documents.length, 1);
    assert.equal(wb.activeDocument().query, "");
    assert.equal(wb.activeDocument().connectionId, active.connectionId);
    assert.deepEqual(wb.state.library, library);
    assert.equal(wb.artifacts.revision, artifactsRevision);
    assert.deepEqual([wb.state.agentReadEnabled, wb.state.agentResultsEnabled], grants);
    assert.equal(native.executions.length, 0);
    await wb.close();
    const restored = new Workbench({ id: "close-all", native, artifactsRoot: root });
    t.after(() => restored.close());
    await restored.initialize();
    assert.deepEqual(restored.state.closedDocuments, retained);
    await restored.action("document.reopen", { id: active.id });
    const savedActive = open.find(doc => doc.id === active.id);
    assert.equal(restored.activeDocument().query, savedActive.query);
    assert.deepEqual(restored.activeDocument().parameters, savedActive.parameters);
});

test("capacity confirmation is exact, ordered, UI-only and rejects malformed or stale requests atomically", async t => {
    const { wb } = await fixture(t);
    const before = wb.snapshot();
    await assert.rejects(wb.action("document.closeAll", request(wb)), { code: "CLOSED_DOCUMENT_LIMIT" });
    for (const ids of [null, "old-0", [1], [""], ["old-0", "old-0"], Array.from({ length: 21 }, (_, i) => `old-${i}`)])
        await assert.rejects(wb.action("document.closeAll", request(wb, ids)), { code: "INVALID_INPUT" });
    for (const ids of [["old-0"], ["old-1", "old-0"], ["old-0", "missing"], ["old-0", "old-1", "old-2"]])
        await assert.rejects(wb.action("document.closeAll", request(wb, ids)), { code: "REVISION_CONFLICT" });
    const confirmed = request(wb, ["old-0", "old-1"]);
    await assert.rejects(wb.action("document.closeAll", confirmed, "agent"), { code: "USER_ACTION_REQUIRED" });
    await assert.rejects(wb.action("document.closeAll", { ...confirmed, activeDocumentId: "stale" }), { code: "REVISION_CONFLICT" });
    await assert.rejects(wb.action("document.closeAll", { ...confirmed, documentIds: confirmed.documentIds.slice(1) }), { code: "REVISION_CONFLICT" });
    assert.deepEqual(wb.snapshot(), before);
});

test("exact capacity closes without confirmation and refuses unnecessary eviction", async t => {
    const { wb } = await fixture(t, 18);
    const closed = structuredClone(wb.state.closedDocuments), open = structuredClone(wb.state.documents);
    await assert.rejects(wb.action("document.closeAll", request(wb, ["old-0"])), { code: "REVISION_CONFLICT" });
    assert.deepEqual(await wb.action("document.closeAll", request(wb)), { closedCount: 2, discardedCount: 0 });
    assert.deepEqual(wb.state.closedDocuments, [...closed, ...open]);
});

test("active runs, refused draft saves and persistence failures never evict confirmed drafts", async t => {
    const { wb, native } = await fixture(t);
    for (const status of ["queued", "executing", "streaming", "cancelling"]) {
        wb.state.runs = [{ id: "synthetic-run", documentId: wb.activeDocument().id, status }];
        const before = wb.snapshot();
        await assert.rejects(wb.action("document.closeAll", request(wb, ["old-0", "old-1"])), { code: "RUNNING" });
        assert.deepEqual(wb.snapshot(), before);
    }
    wb.state.runs = [];
    const before = wb.snapshot();
    const client = wb.authoring.connect(event => {
        if (event.phase === "prepare") wb.authoring.acknowledge({ ...event, ready: false });
    });
    try {
        await assert.rejects(wb.action("document.closeAll", request(wb, ["old-0", "old-1"])), { code: "DRAFT_NOT_READY" });
    } finally { client.close(); }
    assert.deepEqual(wb.snapshot(), before);
    const nativeRequest = native.request.bind(native);
    native.request = async (method, payload) => {
        if (method === "store.write") throw Object.assign(new Error("Synthetic disk failure"), { code: "WRITE_FAILED" });
        return nativeRequest(method, payload);
    };
    await assert.rejects(wb.action("document.closeAll", request(wb, ["old-0", "old-1"])), { code: "WRITE_FAILED" });
    assert.deepEqual(wb.snapshot(), before);
});

test("rechecks the recovery list after connected drafts prepare, before deleting anything", async t => {
    const { wb } = await fixture(t);
    const open = structuredClone(wb.state.documents);
    let updated;
    const client = wb.authoring.connect(event => {
        if (event.phase !== "prepare") return;
        [wb.state.closedDocuments[0], wb.state.closedDocuments[1]] = [wb.state.closedDocuments[1], wb.state.closedDocuments[0]];
        updated = structuredClone(wb.state.closedDocuments);
        wb.authoring.acknowledge({ ...event, ready: true });
    });
    try {
        await assert.rejects(wb.action("document.closeAll", request(wb, ["old-0", "old-1"])), { code: "REVISION_CONFLICT" });
    } finally { client.close(); }
    assert.deepEqual(wb.state.documents, open);
    assert.deepEqual(wb.state.closedDocuments, updated);
});
