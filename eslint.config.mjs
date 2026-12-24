import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import prettier from "eslint-config-prettier/flat";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
  globalIgnores([
    "node_modules/**",
    "dist/**",
    "packages/*/dist/**",
    "examples/*/dist/**",
    "examples/*/node_modules/**",
    ".runtime/**",
    ".cache/**",
    "artifacts/**",
    "test-results/**",
    "playwright-report/**",
    "docs/evidence/**",
    "docs/security/attribution-operations/artifacts/**",
    "docs/security/terminal-fault/artifacts/**",
    "docs/security/terminal-fault-correction/artifacts/**",
    "docs/security/final-candidate/artifacts/**",
    "public/app.js",
    "public/app.js.map",
  ]),
  {
    files: ["**/*.{ts,tsx,mjs}"],
    extends: [js.configs.recommended],
    rules: {
      curly: ["error", "all"],
      eqeqeq: ["error", "always"],
      "no-eval": "error",
      "no-new-func": "error",
      "no-var": "error",
      "prefer-const": "error",
      "object-shorthand": "error",
    },
  },
  {
    files: ["**/*.mjs"],
    languageOptions: { globals: globals.node },
  },
  {
    files: [
      "scripts/benchmark.mjs",
      "tests/consumers/browser.mjs",
      "tests/consumers/vue35/browser.mjs",
      "scripts/test-consumers.mjs",
      "tests/consumers/native-hydration.mjs",
    ],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ["**/*.{ts,tsx}"],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: {
        project: [
          "./tsconfig.server.json",
          "./tsconfig.browser.json",
          "./tsconfig.e2e.json",
          "./tsconfig.qualification.json",
          "./examples/board/tsconfig.json",
        ],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "@typescript-eslint/no-confusing-void-expression": [
        "error",
        { ignoreArrowShorthand: true, ignoreVoidOperator: true },
      ],
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "@typescript-eslint/no-unnecessary-condition": [
        "error",
        { allowConstantLoopConditions: true },
      ],
    },
  },
  {
    files: ["src/**/domain/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "node:*",
                "**/application/**",
                "**/infrastructure/**",
                "**/server/**",
                "**/web/**",
                "**/protocol/**",
              ],
              message: "Domain dependencies must point inward.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/**/application/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*", "**/infrastructure/**", "**/server/**", "**/web/**"],
              message: "Application code depends on ports and domain rules.",
            },
          ],
        },
      ],
    },
  },
  {
    // esbuild drops the unused parts of zod only behind a namespace import (docs/adr/014-one-copy-of-zod.md).
    files: ["src/**/*.{ts,tsx}", "examples/**/*.{ts,tsx,mjs}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            'ImportDeclaration[source.value="zod"] > :not(ImportNamespaceSpecifier, Literal)',
          message: 'Write import * as z from "zod".',
        },
      ],
    },
  },
  {
    files: ["tests/**/*.{ts,tsx}"],
    rules: {
      // Async port doubles and runtime witnesses intentionally test states outside static narrowing.
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
    },
  },
  prettier,
  {
    files: ["**/*.{ts,tsx,mjs}"],
    rules: {
      // Code shape remains explicit after formatter compatibility disables layout rules.
      curly: ["error", "all"],
      "one-var": ["error", "never"],
      "max-statements-per-line": ["error", { max: 1 }],
    },
  },
);
