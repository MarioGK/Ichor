using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Abstractions.Agents;

public interface ISpecialistRegistry
{
    IReadOnlyList<SpecialistContract> ListSpecialists();
    SpecialistContract? GetSpecialist(string specialistKey);
    IReadOnlyList<SpecialistContract> GetByRole(SpecialistRole role);
    NoeResult<bool> ValidateReferences(IReadOnlySet<string> knownProfiles, IReadOnlySet<string> knownSkills);
}
