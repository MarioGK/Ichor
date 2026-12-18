using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;

namespace Noe.Sandboxes.Budget;

/// <summary>
/// Dependency injection registration for the S08 sandbox budget engine (<see cref="ISandboxBudgetService"/>).
/// </summary>
public static class NoeSandboxBudgetServiceCollectionExtensions
{
    /// <summary>
    /// Registers <see cref="SandboxBudgetService"/> (as <see cref="ISandboxBudgetService"/>) with the
    /// default thread-safe <see cref="InMemoryBudgetStore"/> (unless another <see cref="IBudgetStore"/> is registered).
    /// </summary>
    public static IServiceCollection AddNoeSandboxBudget(
        this IServiceCollection services,
        Action<SandboxBudgetOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new SandboxBudgetOptions();
        configure?.Invoke(options);

        return services.AddNoeSandboxBudget(options);
    }

    /// <summary>
    /// Registers <see cref="SandboxBudgetService"/> with a pre-configured <see cref="SandboxBudgetPolicy"/>.
    /// </summary>
    public static IServiceCollection AddNoeSandboxBudget(
        this IServiceCollection services,
        SandboxBudgetPolicy policy)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(policy);

        return services.AddNoeSandboxBudget(new SandboxBudgetOptions { Policy = policy });
    }

    /// <summary>
    /// Registers <see cref="SandboxBudgetService"/> using <c>monthly_budget_usd</c> and <c>soft_cap_pct</c>
    /// from <see cref="Agent37ProviderOptions"/> (§24.1).
    /// </summary>
    public static IServiceCollection AddNoeSandboxBudget(
        this IServiceCollection services,
        Agent37ProviderOptions agent37Options)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(agent37Options);

        return services.AddNoeSandboxBudget(SandboxBudgetOptions.FromAgent37Options(agent37Options));
    }

    /// <summary>
    /// Registers <see cref="SandboxBudgetService"/> using a pre-configured <see cref="SandboxBudgetOptions"/> instance.
    /// </summary>
    public static IServiceCollection AddNoeSandboxBudget(
        this IServiceCollection services,
        SandboxBudgetOptions options)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(options);

        var validation = options.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(options));

        services.TryAddSingleton(TimeProvider.System);
        services.AddSingleton(options);
        services.AddSingleton(options.Policy);
        services.TryAddSingleton<IBudgetStore, InMemoryBudgetStore>();

        services.AddSingleton(sp => new SandboxBudgetService(
            sp.GetRequiredService<SandboxBudgetOptions>(),
            sp.GetRequiredService<IBudgetStore>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetService<IBudgetAlertSink>()));

        services.AddSingleton<ISandboxBudgetService>(sp => sp.GetRequiredService<SandboxBudgetService>());
        services.AddSingleton<IExtendableSandboxBudgetService>(sp => sp.GetRequiredService<SandboxBudgetService>());

        return services;
    }

    /// <summary>
    /// Registers <see cref="SqliteBudgetStore"/> backed by the host's <see cref="ISqliteWriteExecutor"/>
    /// alongside <see cref="SandboxBudgetService"/>.
    /// </summary>
    public static IServiceCollection AddNoeSandboxBudgetSqlite(
        this IServiceCollection services,
        Action<SandboxBudgetOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        services.Replace(ServiceDescriptor.Singleton<IBudgetStore>(
            sp => new SqliteBudgetStore(sp.GetRequiredService<ISqliteWriteExecutor>())));

        return services.AddNoeSandboxBudget(configure);
    }

    /// <summary>
    /// Registers a standalone file-backed <see cref="SqliteBudgetStore"/> alongside <see cref="SandboxBudgetService"/>.
    /// </summary>
    public static IServiceCollection AddNoeSandboxBudgetSqlite(
        this IServiceCollection services,
        string databasePath,
        Action<SandboxBudgetOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentException.ThrowIfNullOrWhiteSpace(databasePath);

        services.Replace(ServiceDescriptor.Singleton<IBudgetStore>(_ => new SqliteBudgetStore(databasePath)));

        return services.AddNoeSandboxBudget(configure);
    }
}
