import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { stringify } from "yaml";
import { NativeClient } from "../src/extension/native-client.mjs";

test("native connection export strips secrets and round-trips mixed transport/auth without connecting", async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "connection-export-native-")), clients = [];
    t.after(async () => { for (const client of clients) await client.close(); await rm(root, { recursive: true, force: true }); });
    const create = async name => {
        const client = new NativeClient({ root: path.resolve("."), artifactsRoot: path.join(root, name), executable: process.env.DAX_WORKBENCH_ENGINE });
        clients.push(client); await client.start(); return client;
    };
    const native = await create("sender"), recipient = await create("recipient"), selections = [];
    for (const spec of [
        { kind: "windows-msolap", name: "Duplicate display", connectionString: "Provider=MSOLAP.8;Data Source=powerbi://api.powerbi.com/v1.0/myorg/Fixture;Initial Catalog=Model;Cube=TestCube;Integrated Security=SSPI;Locale Identifier=1033;User ID=PRIVATE_USER;Password=PRIVATE_PASSWORD;EffectiveUserName=PRIVATE_IMPERSONATION;CustomData=PRIVATE_CUSTOM;Roles=PRIVATE_ROLE;UnknownProperty=PRIVATE_UNKNOWN" },
        { kind: "msolap", name: "Duplicate display", authMode: "azure-cli", connectionString: "Data Source=powerbi://api.powerbi.com/v1.0/myorg/Fixture;Initial Catalog=Cloud" },
        { kind: "msolap", name: "../Unselected", connectionString: "Data Source=unselected.invalid;Initial Catalog=DO_NOT_EXPORT" },
        { kind: "powerbi-rest", name: "REST fixture", authMode: "azure-cli", workspaceId: "aaaaaaaa-1111-2222-3333-444444444444", datasetId: "bbbbbbbb-1111-2222-3333-444444444444", tenantId: "cccccccc-1111-2222-3333-444444444444" },
    ]) selections.push((await native.request("connection.add", spec)).connection);
    const selected = [selections[0], selections[1], selections[3]];
    const exported = await native.request("connections.export", { connectionIds: selected.map(item => item.id) });
    const encoded = JSON.stringify(exported);
    assert.doesNotMatch(encoded, /PRIVATE_|DO_NOT_EXPORT|unselected\.invalid|\[REDACTED\]/);
    assert.doesNotMatch(encoded, /Password|EffectiveUserName|CustomData|UnknownProperty|User ID/);
    assert.match(exported.profiles[0].configuration.connection_string, /cube=TestCube/i);
    assert.match(exported.profiles[0].configuration.connection_string, /provider=MSOLAP.8/i);
    assert.match(exported.profiles[0].configuration.connection_string, /locale identifier=1033/i);
    assert.equal(exported.profiles[1].configuration.auth_mode, "azure-cli");
    assert.equal(exported.profiles[2].configuration.transport, "powerbi-rest");
    const directory = path.join(root, "bundle"); await mkdir(directory);
    for (const [i, profile] of exported.profiles.entries())
        await writeFile(path.join(directory, `connection-${i + 1}.yaml`), stringify(profile.configuration));
    const imported = (await recipient.request("connections.import", { directory, kind: "windows-msolap" })).connections.filter(item => item.id !== "demo:contoso");
    assert.deepEqual(imported.map(item => [item.name, item.kind, item.authMode, item.model]).sort(),
        selected.map(item => [item.name, item.kind, item.authMode, item.model]).sort());
    const again = await recipient.request("connections.export", { connectionIds: selected.map(item => imported.find(copy => copy.kind === item.kind && copy.name === item.name).id) });
    assert.deepEqual(again.profiles.map(item => item.configuration), exported.profiles.map(item => item.configuration));
    const one = await create("one");
    assert.equal((await one.request("connections.import", { directory, connectionName: "connection-2" })).connections.length, 2);
    assert.deepEqual((await recipient.request("connections.import", { directory })).connections.filter(item => item.id !== "demo:contoso"), imported);
    await one.close();
    const restarted = await create("one");
    assert.equal((await restarted.request("connections.list")).connections.find(item => item.name === "Duplicate display").authMode, "azure-cli");
    const legacy = path.join(root, "legacy"); await mkdir(legacy);
    await writeFile(path.join(legacy, "old.yaml"), 'connection_string: "Provider=MSOLAP;Data Source=localhost:1;Initial Catalog=Legacy"');
    await writeFile(path.join(legacy, "new.yaml"), stringify(exported.profiles[1].configuration));
    const mixed = await restarted.request("connections.import", { directory: legacy, kind: "windows-msolap" });
    assert.equal(mixed.connections.find(item => item.name === "old").kind, "windows-msolap");
    assert.equal(mixed.connections.find(item => item.id.startsWith("import:portable:") && item.authMode === "azure-cli").kind, "msolap");

    const invalid = path.join(root, "invalid"); await mkdir(invalid);
    const before = await recipient.request("connections.list");
    await writeFile(path.join(invalid, "a-valid.yaml"), stringify(exported.profiles[0].configuration));
    for (const configuration of [
        { ...exported.profiles[1].configuration, workbench_connection_version: 2 },
        { ...exported.profiles[1].configuration, password: "PRIVATE_PASSWORD" },
        { ...exported.profiles[0].configuration, connection_string: "Provider=MSOLAP;Data Source=fixture;Password=PRIVATE_PASSWORD" },
        { ...exported.profiles[0].configuration, auth_mode: "azure-cli" },
        { ...exported.profiles[1].configuration, transport: "desktop" },
    ]) {
        await writeFile(path.join(invalid, "b-invalid.yaml"), stringify(configuration));
        await assert.rejects(recipient.request("connections.import", { directory: invalid }));
        assert.deepEqual(await recipient.request("connections.list"), before, "A failed mixed import must be atomic.");
    }
    await writeFile(path.join(invalid, "b-invalid.yaml"), `${stringify(exported.profiles[0].configuration)}name: "duplicate field"\n`);
    await assert.rejects(recipient.request("connections.import", { directory: invalid }), { code: "INVALID_BUNDLE" });
    assert.deepEqual(await recipient.request("connections.list"), before);

    const configured = path.join(root, "configured"); await mkdir(configured);
    await writeFile(path.join(configured, "dataset-only.yaml"),
        'transport: powerbi_rest\ndataset_id: "dddddddd-1111-2222-3333-444444444444"\nauth_mode: azure_cli\n');
    const discovered = await native.request("connections.import", { directory: configured, source: "dax-query" });
    const dataset = discovered.connections.find(item => item.name === "dataset-only");
    const datasetExport = (await native.request("connections.export", { connectionIds: [dataset.id] })).profiles[0].configuration;
    assert.equal(datasetExport.transport, "powerbi-rest");
    assert.equal("workspace_id" in datasetExport, false);
    assert.equal("tenant_id" in datasetExport, false);
    await writeFile(path.join(configured, "dataset-only.yaml"), stringify(datasetExport));
    const datasetImported = (await recipient.request("connections.import", { directory: configured })).connections.find(item => item.name === "dataset-only");
    assert.deepEqual((await recipient.request("connections.export", { connectionIds: [datasetImported.id] })).profiles[0].configuration, datasetExport);
    for (const address of ["https://PRIVATE_USER:PRIVATE_PASSWORD@example.invalid/model", "https://example.invalid/model?token=PRIVATE_TOKEN",
        "https://example.invalid/model#PRIVATE_TOKEN", "C:\\local\\private.cub"]) {
        const item = (await native.request("connection.add", { name: "Unsafe endpoint fixture", connectionString: `Data Source=${address};Initial Catalog=Model` })).connection;
        await assert.rejects(native.request("connections.export", { connectionIds: [item.id] }), error => {
            assert.equal(error.code, "CONNECTION_NOT_PORTABLE");
            assert.doesNotMatch(error.message, /PRIVATE_|example.invalid|private.cub/);
            return true;
        });
    }
    for (const payload of [{ connectionIds: [] }, { connectionIds: [selected[0].id, selected[0].id] }, { connectionIds: [selected[0].id], includeSecrets: true }])
        await assert.rejects(native.request("connections.export", payload), { code: "INVALID_CONNECTION_EXPORT" });
    await assert.rejects(native.request("connections.export", { connectionIds: ["demo:contoso"] }), { code: "CONNECTION_NOT_PORTABLE" });
    const largeIds = [];
    for (let i = 0; i < 36; i++) largeIds.push((await native.request("connection.add", {
        name: `Size limit fixture ${i}`, connectionString: `Data Source=localhost:1;Initial Catalog=${"x".repeat(30000)}`,
    })).connection.id);
    await assert.rejects(native.request("connections.export", { connectionIds: largeIds }), { code: "CONNECTION_EXPORT_LIMIT" });
    assert.equal((await native.request("health")).protocolVersion, 1, "Oversize exports must fail without crashing the native protocol.");
});
