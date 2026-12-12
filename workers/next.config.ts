import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  basePath: "/stint",
  images: { unoptimized: true },
};

export default nextConfig;

import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
initOpenNextCloudflareForDev();
