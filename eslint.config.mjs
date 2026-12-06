import firebaseRulesPlugin from "@firebase/eslint-plugin-security-rules";

export default [
  {
    ignores: ["dist/**/*", "scp/web/dist/**/*", "node_modules/**/*", "scp/web/node_modules/**/*", "**/*.ts", "**/*.tsx", "**/*.js", "**/*.mjs"],
  },
  {
    files: ["**/*.rules"],
    ...firebaseRulesPlugin.configs["flat/recommended"],
  },
];
