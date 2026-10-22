import { EventEmitter } from "node:events";
import { MemoryResults } from "./memory-results.mjs";

export const builderObjects = [
  { id: "t:sales", kind: "table", name: "Sales" },
  { id: "t:products", kind: "table", name: "Products" },
  { id: "t:private", kind: "table", name: "Private facts", isHidden: true },
  { id: "m:published", kind: "measure", name: "Published total", table: "Private facts", dataType: "Decimal", isHidden: false },
  { id: "m:stage", kind: "measure", name: "Stage total", table: "Private facts", dataType: "Decimal", isHidden: true },
  { id: "c:private", kind: "column", name: "Fact value", table: "Private facts", dataType: "Decimal", isHidden: false },
  { id: "c:region", kind: "column", name: "Region", table: "Sales", dataType: "String" },
  { id: "c:amount", kind: "column", name: "Amount", table: "Sales", dataType: "Decimal" },
  { id: "c:date", kind: "column", name: "Order Date", table: "Sales", dataType: "DateTime", displayFolder: "Dates" },
  { id: "c:active", kind: "column", name: "Active", table: "Sales", dataType: "Boolean" },
  { id: "c:internal", kind: "column", name: "Internal Key", table: "Sales", dataType: "Int64", isHidden: true },
  { id: "c:category", kind: "column", name: "Category", table: "Products", dataType: "String" },
  { id: "m:revenue", kind: "measure", name: "Revenue", table: "Sales", dataType: "Decimal", expression: "SUM('Sales'[Amount])", displayFolder: "Financials\\Revenue" },
  { id: "m:orders", kind: "measure", name: "Orders", table: "Sales", dataType: "Int64", expression: "COUNTROWS('Sales')", displayFolder: "Counts" },
];

export class BuilderNative extends EventEmitter {
  constructor() { super(); this.store = new Map(); this.executions = []; }
  createResultStore(options) { return new MemoryResults(options); }
  async start() {}
  async close() {}
  async request(method, params = {}) {
    switch (method) {
      case "health": return { protocolVersion: 1, version: "builder-test-double" };
      case "connections.list": return { connections: [{ id: "demo:contoso", name: "Query Builder fixture (synthetic)", kind: "synthetic", model: "Fixture only", capabilities: { parameters: { status: "supported", reason: "Test double: captures scalar bindings without evaluating DAX." } } }] };
      case "schema.get": return { connectionId: params.connectionId, objects: structuredClone(builderObjects), hierarchies: [{ id: "h:orders", name: "Order timeline", kind: "hierarchy", table: "Sales", qualifiedName: "[Sales].[Order timeline]", source: "MDSCHEMA_HIERARCHIES", levels: [{ id: "l:region", name: "Region", ordinal: 1, columnId: "c:region" }, { id: "l:date", name: "Order Date", ordinal: 2, columnId: "c:date" }] }], warnings: ["Controller/UI fixture only. No semantic engine or live data is used."], fetchedAt: new Date().toISOString() };
      case "store.read": return structuredClone(this.store.get(params.key) ?? { value: null, revision: 0 });
      case "store.write": {
        const old = this.store.get(params.key) ?? { revision: 0 };
        if (old.revision !== params.expectedRevision) throw Object.assign(new Error("Store conflict"), { code: "REVISION_CONFLICT" });
        const saved = { revision: old.revision + 1, value: structuredClone(params.value) };
        this.store.set(params.key, saved); return { revision: saved.revision };
      }
      case "query.execute":
        this.executions.push(structuredClone(params));
        return { status: "completed", rowCount: 0, durationMs: 1, resultSets: [], truncated: false, warnings: ["Test double: generated DAX was captured, not evaluated."] };
      default: throw new Error(`Unexpected test operation: ${method}`);
    }
  }
}
