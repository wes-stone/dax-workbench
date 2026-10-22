import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fail } from "../../src/application/policy.mjs";

// Controller test double only. Installed workbenches always use NativeResults.
export class MemoryResults {
    constructor({ id, artifactsRoot }) {
        this.id = id; this.root = artifactsRoot; this.rows = new Map(); this.nativeCache = false;
    }
    beginSet(event) { this.rows.set(`${event.runId}:${event.resultSetId}`, []); }
    append(event) {
        const rows = this.rows.get(`${event.runId}:${event.resultSetId}`);
        if (!rows || !Array.isArray(event.rows) || event.offset !== rows.length) throw fail("RESULT_CORRUPT", "Invalid fixture stream.");
        rows.push(...event.rows);
        return { offset: event.offset, count: event.rows.length, total: rows.length };
    }
    data(run, set) {
        const rows = this.rows.get(`${run.id}:${set.id}`);
        if (!rows) throw fail("RESULT_NOT_RETAINED", "Fixture rows were not retained.");
        return rows;
    }
    async page(run, set, offset, limit) {
        const rows = this.data(run, set);
        return { rows: rows.slice(offset, offset + limit), offset, total: rows.length };
    }
    async select(cells) {
        return cells.map(c => this.data({ id: c.runId }, { id: c.resultSetId })[c.row][c.column]);
    }
    hash(value) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
    file(run) { return path.join(this.root, "results", this.id, `${run.id}.json`); }
    async pin(run) {
        const resultSets = Object.fromEntries(run.resultSets.map(set => [set.id, this.data(run, set)]));
        const file = this.file(run), temp = `${file}.${randomUUID()}.tmp`;
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(temp, JSON.stringify({ schemaVersion: 1, runId: run.id, resultSets, checksum: this.hash(resultSets) }));
        await rename(temp, file);
    }
    async restore(run) {
        const file = this.file(run);
        if ((await stat(file)).size > 150 * 1024 * 1024) throw fail("RESULT_TOO_LARGE", "Fixture exceeds snapshot size.");
        const saved = JSON.parse(await readFile(file, "utf8"));
        if (saved.runId !== run.id || saved.schemaVersion !== 1 || saved.checksum !== this.hash(saved.resultSets)) throw fail("RESULT_CORRUPT", "Pinned fixture checksum is invalid.");
        for (const set of run.resultSets) {
            if (!Array.isArray(saved.resultSets[set.id]) || saved.resultSets[set.id].length !== set.rowCount) throw fail("RESULT_CORRUPT", "Pinned fixture is incomplete.");
        }
        for (const set of run.resultSets) this.rows.set(`${run.id}:${set.id}`, saved.resultSets[set.id]);
    }
    async trim(keep) {
        for (const key of this.rows.keys()) if (!keep.includes(key.split(":")[0])) this.rows.delete(key);
    }
    async compare(left, right) {
        return left.resultSets.length === right.resultSets.length && left.resultSets.every((a, i) => {
            const b = right.resultSets[i];
            return JSON.stringify(a.columns.map(c => [c.name, c.dataType])) === JSON.stringify(b.columns.map(c => [c.name, c.dataType]))
                && JSON.stringify(this.data(left, a)) === JSON.stringify(this.data(right, b));
        });
    }
    async export(run, set, format) {
        const rows = this.data(run, set);
        if (format === "json") return { contentType: "application/json; charset=utf-8", content: JSON.stringify({
            runId: run.id, connectionKind: run.connectionKind, query: run.query, status: run.status,
            truncated: run.truncated, warnings: run.warnings, columns: set.columns, rows,
        }, null, 2) };
        const escape = (value, column) => {
            let text = value === null ? "" : String(value);
            const numeric = column && /int|decimal|currency|double|float|numeric|number/i.test(column.dataType) && /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text);
            if (!numeric && /^\s*[=+\-@]/.test(text)) text = "'" + text;
            return `"${text.replaceAll('"', '""')}"`;
        };
        return { contentType: "text/csv; charset=utf-8", content: "\uFEFF" + [set.columns.map(c => escape(c.name)).join(","), ...rows.map(row => row.map((v, i) => escape(v, set.columns[i])).join(","))].join("\r\n") };
    }
}
