import type { NextConfig } from "next";

// One browser origin: /api/* is proxied to the ASP.NET API so session cookies stay first-party.
const api = process.env.FOLIO_API ?? "http://127.0.0.1:5080";

const config: NextConfig = {
  // H5: the self-hosted image (apps/web/Dockerfile) runs the standalone server.
  ...(process.env.FOLIO_STANDALONE ? { output: "standalone" as const } : {}),
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${api}/api/:path*` }];
  },
};
export default config;
