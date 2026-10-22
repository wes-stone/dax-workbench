import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { Workbench } from "../src/application/workbench.mjs";
import { BuilderNative } from "./fixtures/builder-native.mjs";
import { CONNECTION_SHARE_LIMITS } from "../src/application/connection-sharing.mjs";

async function fixture(t) {
    const root = await mkdtemp(path.join(os.tmpdir(), "connection-share-")), native = new BuilderNative();
    const base = native.request.bind(native), calls = [];
    const profiles = [
        { id: "test:a", name: "../Same display", kind: "windows-msolap", model: "Model", authMode: "connection-string" },
        { id: "test:b", name: "../Same display", kind: "powerbi-rest", model: "Other", authMode: "azure-cli" },
        { id: "desktop:1", name: "Local", kind: "desktop" },
    ];
    let endpoint = "powerbi://api.powerbi.com/v1.0/myorg/EXPORT_ONLY";
    native.request = async (method, payload) => {
        calls.push(method);
        if (method === "connections.list") return { connections: [...(await base(method, payload)).connections, ...profiles] };
        if (method === "connections.export") return { profiles: payload.connectionIds.map(id => {
            const profile = profiles.find(item => item.id === id);
            return { connectionId: id, configuration: { workbench_connection_version: 1, name: profile.name, transport: profile.kind,
                auth_mode: profile.authMode, ...(id === "test:a" ? { connection_string: `Provider=MSOLAP;Data Source=${endpoint};Initial Catalog=Model` } : { dataset_id: "bbbbbbbb-1111-2222-3333-444444444444" }) },
                warnings: ["No credentials."] };
        }) };
        return base(method, payload);
    };
    const wb = new Workbench({ id: "sharing", native, artifactsRoot: root });
    await wb.initialize();
    calls.length = 0;
    t.after(async () => { await wb.close(); await rm(root, { recursive: true, force: true }); });
    return { wb, native, calls, changeEndpoint: () => { endpoint += "/changed"; } };
}
test("connection export is selected, transient, UI-only and import-shaped without model or store activity", async t => {
    const { wb, native, calls } = await fixture(t);
    const before = JSON.stringify(wb.snapshot()), store = JSON.stringify([...native.store]);
    const preview = await wb.action("connections.export.prepare", { connectionIds: ["test:b", "test:a"] });
    assert.equal(preview.connectionCount, 2);
    assert.deepEqual(preview.files.map(file => file.name), ["README.md", "connection-1.yaml", "connection-2.yaml"]);
    assert.equal(parse(preview.files[1].content).transport, "powerbi-rest");
    assert.equal(parse(preview.files[2].content).auth_mode, "connection-string");
    assert.match(preview.files[0].content, /Import bundle/);
    assert.match(preview.files[0].content, /legacy provider\/authentication selectors do not override/);
    assert.equal(JSON.stringify(wb.snapshot()), before);
    assert.equal(JSON.stringify([...native.store]), store);
    assert.doesNotMatch(JSON.stringify([wb.context(), wb.builderContext(), wb.connectionsContext()]), /EXPORT_ONLY/);
    const download = await wb.action("connections.export.download", { id: preview.id });
    assert.deepEqual(download, preview);
    download.files[1].content = "tamper";
    assert.deepEqual(await wb.action("connections.export.download", { id: preview.id }), preview);
    assert(calls.every(method => method === "connections.export"));
    for (const action of ["connections.export.prepare", "connections.export.download", "connections.export.unknown"])
        await assert.rejects(wb.action(action, {}, "agent"), { code: "USER_ACTION_REQUIRED" });
    assert.equal(native.executions.length, 0);
});
test("connection export rejects invalid and unsupported selections without native work", async t => {
    const { wb, calls } = await fixture(t);
    for (const connectionIds of [undefined, [], ["test:a", "test:a"], [5], Array(101).fill("test:a")])
        await assert.rejects(wb.action("connections.export.prepare", { connectionIds }), { code: "INVALID_CONNECTION_EXPORT" });
    await assert.rejects(wb.action("connections.export.prepare", { connectionIds: ["test:a"], includeSecrets: true }), { code: "INVALID_CONNECTION_EXPORT" });
    await assert.rejects(wb.action("connections.export.prepare", { connectionIds: ["missing"] }), { code: "CONNECTION_NOT_FOUND" });
    for (const id of ["demo:contoso", "desktop:1"])
        await assert.rejects(wb.action("connections.export.prepare", { connectionIds: [id] }), { code: "CONNECTION_NOT_PORTABLE" });
    assert.deepEqual(calls, []);
});
test("download requires a current unexpired preview and recaptures exact native settings", async t => {
    const { wb, changeEndpoint } = await fixture(t);
    const prepare = () => wb.action("connections.export.prepare", { connectionIds: ["test:a"] });
    const first = await prepare();
    changeEndpoint();
    await assert.rejects(wb.action("connections.export.download", { id: first.id }), { code: "CONNECTIONS_CHANGED" });
    const expired = await prepare();
    wb.connectionSharing.previews.get(expired.id).expires = 0;
    await assert.rejects(wb.action("connections.export.download", { id: expired.id }), { code: "CONNECTION_EXPORT_EXPIRED" });
    const old = await prepare();
    for (let i = 0; i < CONNECTION_SHARE_LIMITS.previews; i++) await prepare();
    await assert.rejects(wb.action("connections.export.download", { id: old.id }), { code: "CONNECTION_EXPORT_EXPIRED" });
    const changed = await prepare();
    wb.state.connections[1].name = "renamed";
    await assert.rejects(wb.action("connections.export.download", { id: changed.id }), { code: "CONNECTIONS_CHANGED" });
    await wb.close();
    assert.equal(wb.connectionSharing.previews.size, 0);
});
test("export rejects configuration changes during capture, provider loss and incorrect identities", async t => {
    const { wb, native } = await fixture(t), base = native.request.bind(native);
    native.request = async (method, payload) => {
        const result = await base(method, payload);
        if (method === "connections.export") native.emit("workbench.registry.invalidated");
        return result;
    };
    const prepare = () => wb.action("connections.export.prepare", { connectionIds: ["test:a"] });
    await assert.rejects(prepare(), { code: "CONNECTIONS_CHANGED" });
    native.request = async () => ({ profiles: [{ connectionId: "wrong", configuration: {}, warnings: [] }] });
    await assert.rejects(prepare(), { code: "CONNECTIONS_CHANGED" });
    native.request = async () => ({ profiles: [{ connectionId: "test:a", configuration: { name: "x".repeat(1024 * 1024) }, warnings: [] }] });
    await assert.rejects(prepare(), { code: "CONNECTION_EXPORT_LIMIT" });
    native.emit("status", { available: false });
    await assert.rejects(prepare(), { code: "NATIVE_UNAVAILABLE" });
});
test("preview expiry during native revalidation still blocks download", async t => {
    const { wb, native } = await fixture(t), base = native.request.bind(native);
    const preview = await wb.action("connections.export.prepare", { connectionIds: ["test:a"] });
    native.request = async (method, payload) => {
        const result = await base(method, payload);
        wb.connectionSharing.previews.get(preview.id).expires = 0;
        return result;
    };
    await assert.rejects(wb.action("connections.export.download", { id: preview.id }), { code: "CONNECTION_EXPORT_EXPIRED" });
});
