using System.Data.Common;
using System.Text.Json;
using YamlDotNet.RepresentationModel;

namespace DaxWorkbench.Host;

public sealed record PortableConnection(string ConnectionId, Dictionary<string, object> Configuration, List<string> Warnings);

public sealed partial class ConnectionRegistry
{
    private static readonly string[] PortableProperties =
        ["Data Source", "Initial Catalog", "Cube", "Provider", "Integrated Security", "Locale Identifier"];

    public object Export(JsonElement parameters)
    {
        var fields = new HashSet<string>(StringComparer.Ordinal);
        if (parameters.ValueKind != JsonValueKind.Object
            || parameters.EnumerateObject().Any(property => property.Name != "connectionIds" || !fields.Add(property.Name))
            || !parameters.TryGetProperty("connectionIds", out var ids) || ids.ValueKind != JsonValueKind.Array
            || ids.GetArrayLength() is < 1 or > 100)
            throw new HostError("INVALID_CONNECTION_EXPORT", "Choose between one and 100 connections to export.");
        var selected = new HashSet<string>(StringComparer.Ordinal);
        var profiles = new List<PortableConnection>();
        var bytes = 16;
        foreach (var value in ids.EnumerateArray())
        {
            if (value.ValueKind != JsonValueKind.String || value.GetString() is not string id
                || id.Length is < 1 or > 256 || !selected.Add(id))
                throw new HostError("INVALID_CONNECTION_EXPORT", "Choose distinct configured connection IDs.");
            if (id == DemoId)
                throw new HostError("CONNECTION_NOT_PORTABLE", "Contoso is already included on each installation; it has no connection to export.");
            var entry = Resolve(id)!;
            if (entry.Kind is not "msolap" and not "windows-msolap" and not "powerbi-rest")
                throw new HostError("CONNECTION_NOT_PORTABLE", "Desktop sessions and unsupported transports cannot be shared. Deselect them and preview again.");
            var text = entry.ConnectionString();
            var mode = NativeConnections.Mode(text);
            var configuration = new Dictionary<string, object>
            {
                ["workbench_connection_version"] = 1, ["name"] = entry.Name,
                ["transport"] = entry.Kind, ["auth_mode"] = mode
            };
            var warnings = new List<string> {
                "Names, endpoints and model identifiers may be internal. Review before sending through an approved private channel.",
                "No credentials or access grants are included. The recipient must use their own identity and model permissions."
            };
            if (entry.Kind == "powerbi-rest")
            {
                var rest = PowerBiRestProfile.Read(text);
                configuration["dataset_id"] = rest.DatasetId;
                if (rest.WorkspaceId != null) configuration["workspace_id"] = rest.WorkspaceId;
                if (rest.TenantId != null) configuration["tenant_id"] = rest.TenantId;
            }
            else
            {
                var builder = entry.Kind == "windows-msolap" ? WindowsMsolapNative.ReadProfile(text)
                    : new DbConnectionStringBuilder { ConnectionString = text };
                configuration["connection_string"] = PortableString(builder);
                warnings.Add("Only server, model, cube, provider, integrated-security mode and locale settings are retained. Credentials, roles, impersonation, custom data and other properties are omitted; access and results may differ for the recipient.");
            }
            var portable = new PortableConnection(id, configuration, warnings);
            bytes += JsonSerializer.SerializeToUtf8Bytes(portable).Length + 1;
            if (bytes > 1_048_576)
                throw new HostError("CONNECTION_EXPORT_LIMIT", "Selected connection settings exceed 1 MiB. Choose fewer connections.");
            profiles.Add(portable);
        }
        return new { profiles };
    }

    private static string PortableString(DbConnectionStringBuilder builder)
    {
        var result = new DbConnectionStringBuilder();
        foreach (var key in PortableProperties)
            if (builder.TryGetValue(key, out var value)) result[key] = value;
        if (!result.TryGetValue("Data Source", out var source) || string.IsNullOrWhiteSpace(source.ToString()))
            throw new HostError("CONNECTION_NOT_PORTABLE", "This profile has no portable server address.");
        var address = source.ToString()!;
        if (address.Any(char.IsControl) || address.StartsWith(@"\\", StringComparison.Ordinal)
            || Uri.TryCreate(address, UriKind.Absolute, out var uri)
                && (uri.IsFile || uri.UserInfo.Length > 0 || uri.Query.Length > 0 || uri.Fragment.Length > 0))
            throw new HostError("CONNECTION_NOT_PORTABLE", "This endpoint contains a file path or embedded identity/URL parameters. Create a credential-free endpoint profile before exporting; no address was silently changed.");
        if (result.TryGetValue("Provider", out var provider)
            && !System.Text.RegularExpressions.Regex.IsMatch(provider.ToString()!, @"^MSOLAP(?:\.\d+)?$", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
            throw new HostError("CONNECTION_NOT_PORTABLE", "This provider identifier is not portable.");
        if (result.TryGetValue("Integrated Security", out var security)
            && !new[] { "SSPI", "ClaimsToken" }.Contains(security.ToString(), StringComparer.OrdinalIgnoreCase))
            throw new HostError("CONNECTION_NOT_PORTABLE", "This integrated-security setting needs manual recipient configuration.");
        if (result.TryGetValue("Locale Identifier", out var locale) && !int.TryParse(locale.ToString(), out _))
            throw new HostError("CONNECTION_NOT_PORTABLE", "This locale setting needs manual recipient configuration.");
        return result.ConnectionString;
    }

    private static RegistryEntry ImportPortable(YamlMappingNode root, string file)
    {
        var kind = Scalar(root, "transport");
        string[] keys = kind == "powerbi-rest"
            ? ["workbench_connection_version", "name", "transport", "auth_mode", "workspace_id", "dataset_id", "tenant_id"]
            : ["workbench_connection_version", "name", "transport", "auth_mode", "connection_string"];
        if (Scalar(root, "workbench_connection_version") != "1"
            || root.Children.Any(pair => pair.Key is not YamlScalarNode key || !keys.Contains(key.Value)
                || pair.Value is not YamlScalarNode))
            throw new HostError("INVALID_BUNDLE", "Unsupported exported connection version or fields. No connections were changed.");
        var name = Scalar(root, "name") ?? "";
        ValidateName(name);
        var mode = Scalar(root, "auth_mode") ?? "";
        var identity = "import:portable:" + Hash(Path.GetFullPath(file).ToUpperInvariant() + "\n" + name);
        if (kind == "powerbi-rest")
        {
            var dataset = Scalar(root, "dataset_id") ?? "";
            var workspace = Scalar(root, "workspace_id");
            var tenant = Scalar(root, "tenant_id");
            if (mode != "azure-cli" || workspace == null && tenant != null)
                throw new HostError("INVALID_BUNDLE", "The exported REST profile requires its original Azure CLI authentication scope.");
            var profile = workspace == null ? PowerBiRestProfile.CreateDataset(dataset)
                : PowerBiRestProfile.Create(workspace, dataset, tenant, mode);
            return CreateRest(name, profile, identity);
        }
        if (kind is not "msolap" and not "windows-msolap")
            throw new HostError("UNSUPPORTED_BUNDLE", "The exported connection transport is unsupported.");
        var text = Scalar(root, "connection_string") ?? "";
        var builder = new DbConnectionStringBuilder { ConnectionString = text };
        if (builder.Keys.Cast<string>().Any(key => !PortableProperties.Contains(key, StringComparer.OrdinalIgnoreCase)))
            throw new HostError("INVALID_BUNDLE", "An exported connection must contain only credential-free connection settings.");
        return Create(name, PortableString(builder), kind, identity, mode);
    }
}
