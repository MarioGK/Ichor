using Microsoft.EntityFrameworkCore.Design;

namespace Noe.Data;

/// <summary>
/// Lets <c>dotnet ef</c> build <see cref="NoeDbContext"/> without a host. Used only to scaffold migrations
/// (<c>dotnet ef migrations add &lt;Name&gt; --project src/Noe.Data --startup-project src/Noe.Data --output-dir Migrations</c>);
/// runtime code goes through <see cref="NoeDbInitializer"/> and <see cref="NoeDataServiceCollectionExtensions.AddNoeData"/>.
/// </summary>
public sealed class NoeDbDesignTimeFactory : IDesignTimeDbContextFactory<NoeDbContext>
{
    public NoeDbContext CreateDbContext(string[] args) =>
        new(NoeDbContext.CreateOptions("Data Source=noe-design-time.db;Pooling=False"));
}
