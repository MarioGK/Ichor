using System.Diagnostics.CodeAnalysis;
using Noe.Abstractions.Policy;

namespace Noe.Ledger;

public sealed class EffectReconcilerRegistry
{
    private readonly Dictionary<string, IEffectReconciler> _byKind = new(StringComparer.Ordinal);

    public EffectReconcilerRegistry(IEnumerable<IEffectReconciler> reconcilers)
    {
        foreach (var reconciler in reconcilers)
        {
            ArgumentException.ThrowIfNullOrWhiteSpace(reconciler.EffectKind);
            if (!_byKind.TryAdd(reconciler.EffectKind, reconciler))
                throw new InvalidOperationException($"Duplicate reconciler for effect kind '{reconciler.EffectKind}'.");
        }
    }

    public bool TryGet(string effectKind, [NotNullWhen(true)] out IEffectReconciler? reconciler) =>
        _byKind.TryGetValue(effectKind, out reconciler);
}
