using Noe.Web.Blazor.State;

namespace Noe.Web.Tests.Blazor;

public sealed class BrowserTimeTests
{
    private static readonly DateTimeOffset Instant = new(2026, 7, 1, 1, 30, 0, TimeSpan.Zero);

    [Fact]
    public void ShowsTheBrowsersClockAndCalendarDay()
    {
        var time = BrowserTime.FromId("America/Sao_Paulo");
        Assert.Equal("22:30", time.Clock(Instant));
        Assert.Equal(new DateOnly(2026, 6, 30), time.Date(Instant));
        Assert.Equal("01:30", BrowserTime.FromId("Not/AZone").Clock(Instant));
        Assert.Equal("01:30", BrowserTime.FromId(null).Clock(Instant));
    }

    [Fact]
    public void DayBoundariesFollowDaylightSaving()
    {
        var time = BrowserTime.FromId("America/New_York");
        var length = time.Boundary(new(2026, 3, 9)) - time.Boundary(new(2026, 3, 8));
        Assert.Equal(TimeSpan.FromHours(23), length);
    }

    [Theory]
    [InlineData("image/png", new byte[] { 137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0 }, true)]
    [InlineData("image/jpeg", new byte[] { 137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0 }, false)]
    [InlineData("image/svg+xml", new byte[] { 60, 115, 118, 103, 0, 0, 0, 0, 0, 0, 0, 0 }, false)]
    public void PastedImagesMustMatchTheirDeclaredType(string type, byte[] header, bool accepted) =>
        Assert.Equal(accepted, NoeAppState.MatchesImageHeader(type, header));
}
