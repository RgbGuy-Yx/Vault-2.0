import type { NextConfig } from "next";

function checkUrl(name: string, protocols: string[]) {
  const value = process.env[name];
  if (!value || !URL.canParse(value) || !protocols.includes(new URL(value).protocol)) {
    throw new Error(`${name} must be a URL starting with ${protocols.join("// or ")}//. See .env.example.`);
  }
}

checkUrl("NEXT_PUBLIC_API_URL", ["https:", "http:"]);
checkUrl("NEXT_PUBLIC_WS_URL", ["wss:", "ws:"]);

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // The Content-Security-Policy needs a fresh nonce per request: see proxy.ts.
  headers: async () => [
    {
      source: "/:path*",
      headers: [
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "Strict-Transport-Security", value: "max-age=31536000" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=()" },
      ],
    },
  ],
};

export default nextConfig;
