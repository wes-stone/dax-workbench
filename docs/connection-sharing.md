# Export selected connections

Available in source builds after `v0.1.0-pilot.1`. The existing pilot ZIP does
not include this feature. Both sender and recipient need a matching updated
frontend, application controller, C# adapter and Rust engine.

## Send a bundle

1. Open **Connections > Export connections**. Nothing is preselected.
2. Check the profiles to include. Search and **Select visible** affect the
   filtered list; hidden selections remain selected. **Clear selection**
   removes all selections. Select at most 100 profiles.
3. Choose **Preview export**. Review each YAML file and the included README.
   Names, endpoints and model identifiers remain plaintext and may be internal.
4. Choose **Download ZIP**. This creates a local download only, not an upload.
   Send it separately through an approved channel.

Contoso is already included on every installation. Power BI Desktop sessions
are machine-local; recipients must discover their own. Neither is exportable.
Preview files use neutral filenames such as `connection-1.yaml`, with the
original display name inside the file.

## Receive a bundle

Extract the ZIP into a local folder. Open **Connections > Import bundle**, enter
that folder and import. Leave **Connection name** blank for all YAML files,
or enter a filename stem such as `connection-1` for one.

Versioned Workbench files preserve each connection's transport and
authentication mode, including mixed Windows MSOLAP, XMLA / ADOMD and Power BI
REST profiles. The import form's provider and authentication selectors apply
only to legacy YAML. Dataset-only REST profiles remain dataset-only.

Recipients need their own model permissions, sign-in and providers.
[Getting started](../GETTING-STARTED.md) covers MSOLAP x64, .NET Framework,
installation and other prerequisites. Azure CLI profiles use the recipient's
already signed-in identity. Import does not sign in, test the connection, run
a query, enable agent access or rebind an existing dashboard. Localhost
addresses refer to the sender's machine and may need replacement.

## Included and excluded settings

| Included | Excluded |
| --- | --- |
| Display name, transport and authentication mode | Passwords, user IDs, tokens and authentication sessions |
| Native server, catalog, cube, MSOLAP provider, integrated-security mode and locale | Roles, impersonation, custom data and unknown connection-string properties |
| REST dataset ID, and workspace/tenant IDs when present | Queries, context notes, results and agent permission switches |

The bundle contains settings, not access grants, and is not anonymized.
Omitted properties and the recipient's identity can change access or results.
Endpoints containing file paths, URL credentials, query parameters or fragments
are rejected rather than silently rewritten.

## Review and failure behavior

Bundles are limited to 1 MiB. Previews expire after 15 minutes; at most four are
retained in memory. Changing the selection clears its preview. Download
revalidates the selected native settings and registry revision; a changed or
expired preview must be refreshed. Closing the workbench discards previews.
Invalid mixed imports fail before adding any connection.

Export is a person-initiated UI action, not a Copilot tool or agent-readable
catalog. Preview contents are not added to saved workbench state or agent
context.

## Developer checks

After building the frontend and both native layers using the existing
[source-build instructions](../INSTALL.md), run:

```powershell
npm run test:connections
npm run test:connections:browser
```

These checks use synthetic profiles and fresh temporary stores, never real
model queries. The browser check uses installed Microsoft Edge headlessly,
blocks non-test origins, imports the actual downloaded ZIP into a fresh
recipient, and covers selection, preview, retry, stale-state handling and
light/dark narrow/wide layouts. It does not capture screenshots or install an
extension.
