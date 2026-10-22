import { randomUUID } from "node:crypto";
import { stringify } from "yaml";
import { fail } from "./policy.mjs";
import { hashProject } from "../integrations/project-generation.mjs";

export const CONNECTION_SHARE_LIMITS = Object.freeze({ connections: 100, bytes: 1024 * 1024, previews: 4, ageMs: 15 * 60_000 });
export class ConnectionSharing {
    constructor(wb) { this.wb = wb; this.previews = new Map(); }
    async capture(connectionIds) {
        const wb = this.wb;
        if (!Array.isArray(connectionIds) || connectionIds.length < 1 || connectionIds.length > CONNECTION_SHARE_LIMITS.connections
            || connectionIds.some(id => typeof id !== "string" || !id || id.length > 256) || new Set(connectionIds).size !== connectionIds.length)
            throw fail("INVALID_CONNECTION_EXPORT", "Choose between one and 100 distinct connections.");
        if (wb.closed || !wb.state.native.available) throw fail("NATIVE_UNAVAILABLE", "Reconnect before exporting connection settings.");
        for (const id of connectionIds) {
            const connection = wb.state.connections.find(item => item.id === id);
            if (!connection) throw fail("CONNECTION_NOT_FOUND", "A selected connection is no longer available. Refresh your selection.");
            if (!["msolap", "windows-msolap", "powerbi-rest"].includes(connection.kind))
                throw fail("CONNECTION_NOT_PORTABLE", "Deselect built-in demos, Desktop sessions and unsupported connections.");
        }
        const revision = wb.connectionsContext({ limit: 1 }).registryRevision;
        const result = await wb.native.request("connections.export", { connectionIds });
        if (wb.closed || !wb.state.native.available || revision !== wb.connectionsContext({ limit: 1 }).registryRevision)
            throw fail("CONNECTIONS_CHANGED", "The connection configuration changed. Preview the export again.");
        if (!Array.isArray(result.profiles) || result.profiles.length !== connectionIds.length
            || result.profiles.some((profile, index) => profile.connectionId !== connectionIds[index]
                || !profile.configuration || !Array.isArray(profile.warnings)))
            throw fail("CONNECTIONS_CHANGED", "The native export did not match your selection. Preview again.");
        if (Buffer.byteLength(JSON.stringify(result)) > CONNECTION_SHARE_LIMITS.bytes)
            throw fail("CONNECTION_EXPORT_LIMIT", "Selected connection settings exceed 1 MiB. Choose fewer connections.");
        return { profiles: result.profiles, fingerprint: hashProject({ revision, profiles: result.profiles }) };
    }
    async prepare(payload) {
        if (Object.keys(payload).some(key => key !== "connectionIds"))
            throw fail("INVALID_CONNECTION_EXPORT", "Only explicitly selected connection IDs may be exported.");
        const request = structuredClone(payload.connectionIds);
        const { profiles, fingerprint } = await this.capture(request);
        const files = profiles.map((profile, index) => ({
            name: `connection-${index + 1}.yaml`, content: stringify(profile.configuration),
        }));
        const warnings = [...new Set(profiles.flatMap(profile => profile.warnings))];
        files.unshift({ name: "README.md", content: `# DAX Workbench connection bundle

This bundle contains ${profiles.length} explicitly selected connection configurations, not credentials or model access.

## Import

Extract the ZIP into a local folder. Open **Connections > Import bundle**, choose that folder and import. Leave Connection name blank to import all files, or enter a filename stem such as \`connection-1\`.

Each versioned Workbench file preserves its own transport and authentication mode; the legacy provider/authentication selectors do not override it. Use an updated Workbench that supports Export connections. Older versions may reject Windows profiles or treat REST files as unsupported.

Recipients need their own model permissions, sign-in and required providers. Windows MSOLAP needs the installed x64 provider and .NET Framework 4.8; Azure CLI profiles use the recipient's already signed-in account. Importing does not sign in, test a connection or run a query. Localhost addresses belong to the sender's machine and may need replacement.

## Review before sharing

${warnings.map(warning => `- ${warning}`).join("\n")}
- Profile names, server/model names and other retained settings are plaintext, not anonymized.
- Queries, context, result rows, authentication sessions and access switches are not included. Use Share model separately for reviewed query/context files.
` });
        const bytes = files.reduce((total, file) => total + Buffer.byteLength(file.name) + Buffer.byteLength(file.content), 0);
        if (bytes > CONNECTION_SHARE_LIMITS.bytes) throw fail("CONNECTION_EXPORT_LIMIT", "The bundle exceeds 1 MiB. Choose fewer connections.");
        for (const [id, record] of this.previews) if (record.expires <= Date.now()) this.previews.delete(id);
        if (this.previews.size >= CONNECTION_SHARE_LIMITS.previews) this.previews.delete(this.previews.keys().next().value);
        const expires = Date.now() + CONNECTION_SHARE_LIMITS.ageMs;
        const preview = { id: randomUUID(), filename: "dax-workbench-connections.zip", connectionCount: profiles.length,
            files, bytes, warnings, expiresAt: new Date(expires).toISOString() };
        this.previews.set(preview.id, { request, fingerprint, expires, preview });
        return structuredClone(preview);
    }
    async download(payload) {
        if (Object.keys(payload).some(key => key !== "id") || typeof payload.id !== "string")
            throw fail("INVALID_CONNECTION_EXPORT", "Download a reviewed connection preview.");
        const record = this.previews.get(payload.id);
        if (!record || record.expires <= Date.now()) throw fail("CONNECTION_EXPORT_EXPIRED", "The preview expired. Preview the connections again.");
        if (record.fingerprint !== (await this.capture(record.request)).fingerprint)
            throw fail("CONNECTIONS_CHANGED", "Connection settings changed since your review. Preview them again before downloading.");
        if (record.expires <= Date.now())
            throw fail("CONNECTION_EXPORT_EXPIRED", "The preview expired. Preview the connections again.");
        return structuredClone(record.preview);
    }
    action(name, payload) {
        if (name === "connections.export.prepare") return this.prepare(payload);
        if (name === "connections.export.download") return this.download(payload);
        throw fail("UNKNOWN_ACTION", "Unsupported connection export action.");
    }
    clear() { this.previews.clear(); }
}
