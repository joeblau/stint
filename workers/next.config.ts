import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  basePath: "/stint",
  devIndicators: false,
  poweredByHeader: false,
  images: { unoptimized: true },
  transpilePackages: ["@stint/replay-core", "@stint/scene"],
  async headers() {
    return [
      { source: "/sw.js", headers: [
        { key: "Cache-Control", value: "no-cache" },
        { key: "Service-Worker-Allowed", value: "/stint/" },
      ] },
    ];
  },
};

export default nextConfig;
