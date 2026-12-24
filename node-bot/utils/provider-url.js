const { isIP } = require("node:net");
const { isLocalOrPrivateHost } = require("../ai/local-ai");

function providerUrl(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Provider must use HTTP(S) without embedded credentials");
  }
  return url;
}

function localProvider(url) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  if ((host === "localhost" || family) && isLocalOrPrivateHost(host)) return true;
  if (family === 4) return host.startsWith("127.");
  if (family !== 6) return false;
  // URL canonicalizes IPv6, including an initial zero run as "::".
  const first = parseInt(host.split(":")[0] || "0", 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

module.exports = { providerUrl, localProvider };
