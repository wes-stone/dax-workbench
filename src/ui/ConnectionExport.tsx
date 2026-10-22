import { useEffect, useRef, useState } from "react";
import type { ConnectionExportPreview, Snapshot } from "../contracts/workbench";
import type { Action } from "./useWorkbench";
import { downloadBlob, errorMessage } from "./api";
import { connectionKindLabel } from "./model";

export function ConnectionExport({ state, action, available, hidden, onBusyChange }: {
  state: Snapshot; action: Action; available: boolean; hidden: boolean; onBusyChange: (busy: boolean) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]), [search, setSearch] = useState("");
  const [preview, setPreview] = useState<ConnectionExportPreview>(), [previewInventory, setPreviewInventory] = useState("");
  const [file, setFile] = useState(""), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<"" | "preview" | "download">("");
  const pending = useRef(false), heading = useRef<HTMLHeadingElement>(null);
  const inventory = JSON.stringify(state.connections);
  const stale = Boolean(preview && previewInventory !== inventory);
  const portable = (kind: string) => ["msolap", "windows-msolap", "powerbi-rest"].includes(kind);
  const matches = state.connections.filter(item => `${item.name} ${item.model ?? ""} ${connectionKindLabel(item.kind)}`.toLowerCase().includes(search.trim().toLowerCase()));
  const missing = selected.filter(id => !state.connections.some(item => item.id === id));
  const selectedFile = preview?.files.find(item => item.name === file) ?? preview?.files[0];
  useEffect(() => { onBusyChange(Boolean(busy)); return () => onBusyChange(false); }, [busy, onBusyChange]);
  useEffect(() => { if (preview && !hidden) heading.current?.focus(); }, [preview, hidden]);
  function change(ids: string[]) { setSelected(ids); setPreview(undefined); setError(""); setNotice(""); }
  async function prepare() {
    if (pending.current) return;
    pending.current = true; setBusy("preview"); setError(""); setNotice("");
    try {
      const value = await action<ConnectionExportPreview>("connections.export.prepare", { connectionIds: selected });
      setPreview(value); setPreviewInventory(inventory); setFile(value.files.find(item => item.name.endsWith(".yaml"))?.name ?? "README.md");
    } catch (reason) { setPreview(undefined); setError(errorMessage(reason)); }
    finally { pending.current = false; setBusy(""); }
  }
  async function download() {
    if (pending.current || !preview || stale) return;
    pending.current = true; setBusy("download"); setError(""); setNotice("");
    try {
      const { zipSync, strToU8 } = await import("fflate");
      const reviewed = await action<ConnectionExportPreview>("connections.export.download", { id: preview.id });
      const bytes = zipSync(Object.fromEntries(reviewed.files.map(item => [item.name, strToU8(item.content)])), { level: 6 });
      downloadBlob(new Blob([new Uint8Array(bytes)], { type: "application/zip" }), reviewed.filename);
      setNotice(`Download started: ${reviewed.filename}. Nothing was uploaded. Recipients extract it and use Connections > Import bundle.`);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { pending.current = false; setBusy(""); }
  }
  return <section className="connection-export" hidden={hidden} aria-label="Export connections" aria-busy={Boolean(busy)}>
    <h3>Export connections</h3>
    <p className="field-help">Choose the profiles to share, review their settings, then download a ZIP. No credentials, queries or results are included. Recipients sign in with their own identity.</p>
    <fieldset disabled={Boolean(busy)} className="connection-export-selection">
      <legend>Connections to include</legend>
      <label className="field-label">Find connections<input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search name, model or transport"/></label>
      <div className="button-row">
        <span role="status">{selected.length} of 100 selected</span>
        <button className="button small" onClick={() => change([...new Set([...selected, ...matches.filter(item => portable(item.kind)).map(item => item.id)])])}
          disabled={!matches.some(item => portable(item.kind)) || new Set([...selected, ...matches.filter(item => portable(item.kind)).map(item => item.id)]).size > 100}>Select visible</button>
        <button className="button small" disabled={!selected.length} onClick={() => change([])}>Clear selection</button>
      </div>
      <div className="connection-export-choices">
        {matches.map(item => <label className="connection-export-choice" key={item.id}>
          <input type="checkbox" checked={selected.includes(item.id)} disabled={!portable(item.kind) || selected.length >= 100 && !selected.includes(item.id)}
            onChange={event => change(event.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))}/>
          <span><strong>{item.name}</strong><small>{connectionKindLabel(item.kind)}{item.model ? ` · ${item.model}` : ""}</small>
            {!portable(item.kind) && <small>{item.kind === "synthetic" ? "Already included on every installation." : item.kind === "desktop" ? "Machine-local session; recipients discover their own Desktop model." : "This transport cannot be exported."}</small>}</span>
        </label>)}
        {!matches.length && <p className="field-help">No matching connections. Clear the search to see all profiles.</p>}
        {missing.map(id => <label className="connection-export-choice" key={id}><input type="checkbox" checked onChange={() => change(selected.filter(value => value !== id))}/><span>Unavailable selected connection — uncheck to continue</span></label>)}
      </div>
    </fieldset>
    <p className="field-help"><strong>Review before sending.</strong> Names, endpoints and model identifiers may be internal. Roles, impersonation and custom properties are not carried over; the recipient's access and results can differ.</p>
    {preview && <section className="connection-export-preview" aria-label="Connection export preview">
      <h4 ref={heading} tabIndex={-1}>Review connection files</h4>
      <p className="field-help">{preview.connectionCount} connections · {preview.files.length} files · {Math.ceil(preview.bytes / 1024)} KiB before compression</p>
      <label className="field-label">Review connection file<select aria-label="Review connection file" value={selectedFile?.name ?? ""} onChange={event => setFile(event.target.value)}>
        {preview.files.map(item => <option key={item.name}>{item.name}</option>)}
      </select></label>
      <pre className="connection-export-code" tabIndex={0} aria-label={selectedFile?.name}>{selectedFile?.content}</pre>
      <details><summary>Included settings and exclusions</summary>{preview.warnings.map(warning => <p key={warning} className="field-help">{warning}</p>)}</details>
    </section>}
    <div className="connection-export-actions">
      {stale && <p className="field-error" role="alert">Connection profiles changed. Refresh the preview before downloading.</p>}
      {error && <p className="field-error" role="alert">{error}</p>}
      {notice && <p className="operation-notice" role="status">{notice}</p>}
      <div className="button-row">
        <button className={`button ${preview ? "" : "primary"}`} disabled={!available || Boolean(busy) || !selected.length || missing.length > 0} onClick={() => void prepare()}>
          {busy === "preview" ? "Preparing..." : preview ? "Refresh preview" : "Preview export"}</button>
        <button className="button primary" disabled={!available || Boolean(busy) || !preview || stale} onClick={() => void download()}>
          {busy === "download" ? "Preparing ZIP..." : "Download ZIP"}</button>
      </div>
      <p className="field-help">Local download only. Nothing is uploaded or connected.</p>
    </div>
  </section>;
}
