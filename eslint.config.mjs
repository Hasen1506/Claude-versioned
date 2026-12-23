import firebaseRulesPlugin from "@firebase/eslint-plugin-security-rules";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

// A short list of rules that catch real defects. Style is left to the author; TypeScript's own strict mode does the rest.
const bugRules = {
  "@typescript-eslint/no-floating-promises": "error",
  "@typescript-eslint/await-thenable": "error",
  "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
  "no-constant-condition": ["error", { checkLoops: false }],
  "no-dupe-else-if": "error",
  "no-self-compare": "error",
  "no-unreachable": "error",
  "no-fallthrough": "error",
  "no-prototype-builtins": "error",
};

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "public/**", "scp/web/public/**", "scp/web/src/api/schema.d.ts", "scp/web/e2e/**"] },
  {
    files: ["server.ts", "server/**/*.ts"],
    ignores: ["**/*.test.ts"],
    plugins: { "@typescript-eslint": tseslint.plugin },
    languageOptions: { parser: tseslint.parser, parserOptions: { project: "./tsconfig.server.json", tsconfigRootDir: import.meta.dirname } },
    rules: bugRules,
  },
  {
    files: ["scp/web/src/**/*.{ts,tsx}"],
    plugins: { "@typescript-eslint": tseslint.plugin, "react-hooks": reactHooks },
    languageOptions: { parser: tseslint.parser, parserOptions: { project: "./scp/web/tsconfig.json", tsconfigRootDir: import.meta.dirname } },
    rules: { ...bugRules, "react-hooks/rules-of-hooks": "error" },
  },
  { files: ["**/*.rules"], ...firebaseRulesPlugin.configs["flat/recommended"] },
);
