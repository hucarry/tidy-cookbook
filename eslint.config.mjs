import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // wrangler dev 的临时打包产物
    ".wrangler/**",
    // 嵌套的 Git 工作树各自运行 lint，避免重复扫描源码和构建产物。
    ".worktrees/**",
  ]),
]);

export default eslintConfig;
