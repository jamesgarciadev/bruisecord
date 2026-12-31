using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Text;
using Brucecord.Application.Auth;
using Brucecord.Domain;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.Tokens;

namespace Brucecord.Infrastructure.Auth;

/// <summary>HS256 access tokens, 15 min (§6.1 / ADR-008). Claims: sub, username, jti.</summary>
public class JwtAccessTokenProvider(IOptions<JwtOptions> options) : IAccessTokenProvider
{
    private readonly JwtOptions _options = options.Value;

    public (string Token, DateTime ExpiresAt) Create(User user)
    {
        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(_options.SigningKey));
        var expires = DateTime.UtcNow.AddMinutes(_options.AccessTokenMinutes);
        var jwt = new JwtSecurityToken(
            issuer: _options.Issuer,
            audience: _options.Audience,
            claims:
            [
                new(JwtRegisteredClaimNames.Sub, user.Id.ToString()),
                new("username", user.Username),
                new(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString()),
                new(LoginTime.Claim, LoginTime.Now()),
            ],
            expires: expires,
            signingCredentials: new SigningCredentials(key, SecurityAlgorithms.HmacSha256));
        return (new JwtSecurityTokenHandler().WriteToken(jwt), expires);
    }
}
