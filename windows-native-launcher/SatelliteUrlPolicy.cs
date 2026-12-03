using System;
using System.Net;
using System.Net.Sockets;

namespace Mana.NativeLauncher;

internal sealed record SatelliteUrlValidationResult(
    bool IsValid,
    string? NormalizedUrl,
    bool IsLocalLoopback,
    bool IsHomeNetwork,
    bool IsTailscale,
    bool IsHttps,
    string? ErrorKey,
    string ErrorMessage);

/// <summary>
/// Validates remote backend URLs for Satellite Mode (#707):
/// - Home network: loopback, RFC1918 private LAN, .local mDNS, and Tailscale (100.64.0.0/10, *.ts.net) over http:// or https://.
/// - Away from home: https:// only (such as a Cloudflare Tunnel or reverse proxy). Plaintext http:// to public hosts is rejected.
/// </summary>
internal static class SatelliteUrlPolicy
{
    public static SatelliteUrlValidationResult Validate(string? rawUrl)
    {
        var trimmed = (rawUrl ?? string.Empty).Trim();
        if (string.IsNullOrEmpty(trimmed) || !Uri.TryCreate(trimmed, UriKind.Absolute, out var uri))
        {
            return Invalid("Settings_Connections_SatelliteUrlErrInvalid", "Enter a valid http:// or https:// URL.");
        }

        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return Invalid("Settings_Connections_SatelliteUrlErrScheme", "URL must start with http:// or https://.");
        }

        var host = uri.IdnHost.TrimEnd('.').ToLowerInvariant();
        if (string.IsNullOrEmpty(host))
        {
            return Invalid("Settings_Connections_SatelliteUrlErrInvalid", "Enter a valid http:// or https:// URL.");
        }

        var isHttps = string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase);
        var isLoopback = uri.IsLoopback || host == "localhost";
        var isTailscale = IsTailscaleHost(host);
        var isHomeLan = IsPrivateLanHost(host);

        if (!isHttps && !isLoopback && !isHomeLan && !isTailscale)
        {
            return Invalid(
                "Settings_Connections_SatelliteUrlErrPlaintextPublic",
                "Away-from-home URLs must use https:// (such as a Cloudflare Tunnel) or Tailscale / home LAN.");
        }

        var normalized = uri.AbsoluteUri.TrimEnd('/');
        return new SatelliteUrlValidationResult(
            IsValid: true,
            NormalizedUrl: normalized,
            IsLocalLoopback: isLoopback,
            IsHomeNetwork: isHomeLan,
            IsTailscale: isTailscale,
            IsHttps: isHttps,
            ErrorKey: null,
            ErrorMessage: string.Empty);
    }

    public static bool IsRemoteUrl(string? url)
    {
        return Uri.TryCreate((url ?? string.Empty).Trim(), UriKind.Absolute, out var uri) && !uri.IsLoopback;
    }

    internal static bool IsTailscaleHost(string host)
    {
        if (IsSafeSuffix(host, ".ts.net"))
        {
            return true;
        }
        if (IPAddress.TryParse(host, out var ip))
        {
            if (ip.IsIPv4MappedToIPv6)
            {
                ip = ip.MapToIPv4();
            }
            if (ip.AddressFamily == AddressFamily.InterNetwork)
            {
                var bytes = ip.GetAddressBytes();
                // 100.64.0.0/10 (Tailscale CGNAT)
                return bytes[0] == 100 && bytes[1] >= 64 && bytes[1] <= 127;
            }
            if (ip.AddressFamily == AddressFamily.InterNetworkV6)
            {
                var bytes = ip.GetAddressBytes();
                // fd7a:115c:a1e0::/48 (Tailscale IPv6)
                return bytes[0] == 0xfd && bytes[1] == 0x7a && bytes[2] == 0x11 && bytes[3] == 0x5c && bytes[4] == 0xa1 && bytes[5] == 0xe0;
            }
        }
        return false;
    }

    internal static bool IsPrivateLanHost(string host)
    {
        if (IsSafeSuffix(host, ".local"))
        {
            return true;
        }
        if (IPAddress.TryParse(host, out var ip))
        {
            if (ip.IsIPv4MappedToIPv6)
            {
                ip = ip.MapToIPv4();
            }
            if (ip.AddressFamily == AddressFamily.InterNetwork)
            {
                var bytes = ip.GetAddressBytes();
                return bytes[0] == 10
                    || (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31)
                    || (bytes[0] == 192 && bytes[1] == 168);
            }
            if (ip.AddressFamily == AddressFamily.InterNetworkV6)
            {
                var bytes = ip.GetAddressBytes();
                // fc00::/7 (ULA) or fe80::/10 (link-local)
                return (bytes[0] & 0xfe) == 0xfc || (bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80);
            }
        }
        return false;
    }

    private static bool IsSafeSuffix(string host, string suffix) =>
        host.EndsWith(suffix, StringComparison.OrdinalIgnoreCase)
        && host.Length > suffix.Length
        && !host.Contains("..", StringComparison.Ordinal);

    private static SatelliteUrlValidationResult Invalid(string errorKey, string fallbackMessage) =>
        new(false, null, false, false, false, false, errorKey, fallbackMessage);
}
