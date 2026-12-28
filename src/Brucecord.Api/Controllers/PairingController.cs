using Brucecord.Application.Common;
using Brucecord.Application.Pairing;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace Brucecord.Api.Controllers;

/// <summary>Letting devices in (docs/phase5-clients-design.md).</summary>
[ApiController]
public class PairingController(PairingService pairing, OwnerPage page, CurrentDevice current, IOptions<PairingOptions> options) : BrucecordControllerBase
{
    /// <summary>What the page has to show first. Open to everyone.</summary>
    [HttpGet("api/pairing")]
    [AllowAnonymous]
    public Task<IActionResult> Status(CancellationToken ct) => AttemptAsync(async () =>
        Ok(new
        {
            required = options.Value.Required,
            paired = current.Device is not null,
            deviceId = current.Device?.Id,
            needsSetup = await pairing.NeedsSetupAsync(ct),
            canRegister = !options.Value.Required || current.Device?.RegisterUntil > DateTime.UtcNow,
        }));

    [HttpPost("api/pairing")]
    [AllowAnonymous]
    public Task<IActionResult> Pair([FromBody] PairRequest? req, CancellationToken ct) => AttemptAsync(async () =>
    {
        var cookie = await pairing.PairAsync(req ?? throw new AppException(400, "Body required."),
            ClientRateLimits.ClientKey(HttpContext.Connection.RemoteIpAddress), current, ct);
        if (cookie is not null) DeviceGate.SetCookie(Response, cookie);
        return NoContent();
    });

    /// <summary>The caller's own live code, or 204.</summary>
    [HttpGet("api/instance/pairing-code")]
    [Authorize]
    public Task<IActionResult> Code(CancellationToken ct) => AttemptAsync(async () => Private(await pairing.FindCodeAsync(CurrentUserId, ct)));

    [HttpPost("api/instance/pairing-code")]
    [Authorize]
    public Task<IActionResult> NewCode(CancellationToken ct) => AttemptAsync(async () => Private(await pairing.CreateCodeAsync(CurrentUserId, ct)));

    /// <summary>Owner only: every account, device and saved address.</summary>
    [HttpGet("api/instance/accounts")]
    [Authorize]
    public Task<IActionResult> Accounts(CancellationToken ct) => AttemptAsync(async () => Private(await page.ReadAsync(CurrentUserId, ct)));

    /// <summary>Owner only: { role?: "Admin" | "Member", disabled?: bool }.</summary>
    [HttpPatch("api/instance/accounts/{accountId:guid}")]
    [Authorize]
    public Task<IActionResult> ChangeAccount(Guid accountId, [FromBody] ChangeAccountRequest? req, CancellationToken ct) => AttemptAsync(async () =>
    {
        await page.ChangeAsync(CurrentUserId, accountId, req ?? throw new AppException(400, "Body required."), ct);
        return NoContent();
    });

    /// <summary>Owner only. Takes effect at once, also in a call.</summary>
    [HttpDelete("api/instance/devices/{deviceId:guid}")]
    [Authorize]
    public Task<IActionResult> RemoveDevice(Guid deviceId, CancellationToken ct) => AttemptAsync(async () =>
    {
        await pairing.RemoveDeviceAsync(CurrentUserId, deviceId, ct);
        return NoContent();
    });

    private IActionResult Private(object? body)
    {
        Response.Headers.CacheControl = "no-store";
        return body is null ? NoContent() : Ok(body);
    }
}
