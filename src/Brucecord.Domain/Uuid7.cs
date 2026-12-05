using System.Security.Cryptography;

namespace Brucecord.Domain;

/// <summary>
/// UUIDv7 generator (RFC 9562) — bible ADR-012: sortable by time, safe to expose.
/// Layout: 48-bit unixTsMs | 4-bit version(7) | 12-bit rand_a | 2-bit variant(10) | 62-bit rand_b.
/// </summary>
public static class Uuid7
{
    public static Guid NewGuid()
    {
        long unixMs = DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond;
        Span<byte> b = stackalloc byte[16];

        b[0] = (byte)(unixMs >> 40);
        b[1] = (byte)(unixMs >> 32);
        b[2] = (byte)(unixMs >> 24);
        b[3] = (byte)(unixMs >> 16);
        b[4] = (byte)(unixMs >> 8);
        b[5] = (byte)unixMs;

        Span<byte> rand = stackalloc byte[10];
        RandomNumberGenerator.Fill(rand);

        // NOTE: new Guid(byte[]) reads the first 8 bytes LITTLE-ENDIAN, so the version nibble
        // that surfaces in ToString() lives in b[7], not b[6] (RFC 9562 network order).
        b[6] = rand[0];                                           // rand_a low 8 bits
        b[7] = (byte)(0x70 | (rand[1] & 0x0F));                   // version 7 + rand_a high 4 bits
        b[8] = (byte)((rand[2] & 0x3F) | 0x80);                    // variant 10
        b[9] = rand[3];
        for (int i = 0; i < 6; i++) b[10 + i] = rand[4 + i];

        return new Guid(b);
    }
}
