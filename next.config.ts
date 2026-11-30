import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  ...(["zsipqwipauzgbqvppwjf", "local"].includes(process.env.DRIVER_PWA_TEST_MODE ?? "")
    ? { distDir: ".next-driver-pwa", allowedDevOrigins: ["172.20.10.4"] }
    : {}),
};

export default nextConfig;
