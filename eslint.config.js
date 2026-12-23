import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

const strykerReason = {
  create: (context) => ({
    Program() {
      for (const { value, loc } of context.sourceCode.getAllComments()) {
        if (/^\s*Stryker disable\b/.test(value) && !/:\s*\S/.test(value)) {
          context.report({
            loc,
            message: "Say why: `Stryker disable next-line <mutator>: reason`",
          });
        }
      }
    },
  }),
};

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    linterOptions: { reportUnusedDisableDirectives: "error" },
  },
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.check.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
    },
  },
  {
    // Plain JavaScript (scripts, config files) is outside the TypeScript projects
    files: ["**/*.{js,mjs,cjs}"],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    // In stdio mode stdout carries MCP frames; only the HTTP entry point may print to it
    files: ["src/**/*.ts"],
    ignores: ["src/http.ts"],
    rules: { "no-console": ["error", { allow: ["error", "warn"] }] },
  },
  {
    plugins: { local: { rules: { "stryker-reason": strykerReason } } },
    rules: { "local/stryker-reason": "error" },
  },
  {
    // it.fails stays allowed: it still runs, and breaks once the bug is fixed
    files: ["tests/**/*.ts"],
    ignores: ["tests/integration/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[property.name=/^(skip|skipIf|runIf|todo)$/]",
          message: "Skipped and todo tests look like coverage but check nothing.",
        },
        {
          selector:
            "CallExpression[callee.name=/^(it|test|describe)$/] > ObjectExpression > Property[key.name=/^(skip|todo)$/]",
          message: "Skipped and todo tests look like coverage but check nothing.",
        },
      ],
    },
  },
  {
    ignores: [
      "dist/",
      "coverage/",
      "reports/",
      ".stryker-tmp/",
      "node_modules/",
      "tests/fixtures/",
    ],
  },
);
