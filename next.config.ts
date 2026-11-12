import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  typedRoutes: true,
  // The scanner runs in a bounded Node worker; include its generated code and
  // runtime dependencies in serverless deployments.
  outputFileTracingIncludes: { "/api/extract": ["./.scan-worker/**/*", ...["boolbase", "cheerio", "cheerio-select", "chrono-node", "css-select", "css-what", "dom-serializer", "domelementtype", "domhandler", "domutils", "encoding-sniffer", "entities", "htmlparser2", "iconv-lite", "nth-check", "parse5", "parse5-htmlparser2-tree-adapter", "parse5-parser-stream", "safer-buffer", "undici", "whatwg-encoding", "whatwg-mimetype"].map((name) => `./node_modules/${name}/**/*`)] },
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Permissions-Policy", value: "camera=(), geolocation=(), microphone=()" },
      ],
    }];
  },
};

export default nextConfig;
