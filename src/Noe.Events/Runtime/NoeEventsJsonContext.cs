using System.Text.Json.Serialization;

namespace Noe.Events.Runtime;

[JsonSerializable(typeof(string?[][]))]
internal sealed partial class NoeEventsJsonContext : JsonSerializerContext;
