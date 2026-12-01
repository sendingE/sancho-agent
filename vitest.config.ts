import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, ...(process.platform === "darwin" ? [] : ["test/**/*.native.test.ts"])],
    restoreMocks: true,
  },
});
