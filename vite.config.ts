import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { componentTagger } from "lovable-tagger";
import { getDevHttpsConfig } from "./vite-ssl";

const apiProxy = {
  "/api": {
    target: "http://127.0.0.1:5000",
    changeOrigin: true,
    timeout: 300000,
    proxyTimeout: 300000,
    rewrite: (reqPath: string) => reqPath.replace(/^\/api/, ""),
  },
};

// https://vitejs.dev/config/
export default defineConfig(({ command, mode }) => {
  const httpsConfig = command === "serve" ? getDevHttpsConfig(__dirname) : undefined;

  return {
    server: {
      host: true,
      port: 8080,
      https: httpsConfig,
      proxy: apiProxy,
      hmr: {
        overlay: false,
      },
    },
    preview: {
      host: true,
      port: 8080,
      https: httpsConfig,
      proxy: apiProxy,
    },
    plugins: [react(), mode === "development" && componentTagger()].filter(Boolean),
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
      },
    },
  };
});
