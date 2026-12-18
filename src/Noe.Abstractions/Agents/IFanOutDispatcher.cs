using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Abstractions.Agents;

public interface IFanOutDispatcher
{
    Task<NoeResult<FanOutBatchStatus>> DispatchAsync(FanOutRequest request, CancellationToken ct);
    Task<FanOutBatchStatus?> GetBatchStatusAsync(RequestId requestId, CancellationToken ct);
    Task<NoeResult<bool>> CancelBatchAsync(RequestId requestId, string reason, CancellationToken ct);
}
