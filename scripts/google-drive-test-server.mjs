import { createServer } from "vite";

// Mid-ceremony hot reloads drop the in-memory Google grant and Vault key.
// Keep the acceptance graph independent of local edits and .env files.
const server = await createServer({
  envDir: false,
  base: "/",
  server: { host: "127.0.0.1", port: 4187, strictPort: true, open: false, hmr: false, watch: null },
});
await server.listen();
