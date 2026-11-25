
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  experimental: {
    serverActions: {
      allowedOrigins: ["localhost:8088", "127.0.0.1:8088"],
    },
  },
};

export default nextConfig;
