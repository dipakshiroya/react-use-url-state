import { defineConfig } from "tsup";

export default defineConfig({
    entry: ["src/index.ts"],   // entry point
    format: ["cjs", "esm"],    // CommonJS + ESM
    dts: true,                 // generate .d.ts files
    sourcemap: true,           // useful for debugging
    clean: true,               // clear dist/ before build
    target: "es2020",
    external: ["react"],       // don't bundle React
});
