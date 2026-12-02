const typescriptChecks = {
  name: "devbyalex/typescript",
  files: ["**/*.{ts,tsx}"],
  linterOptions: {
    reportUnusedDisableDirectives: "error",
  },
  rules: {
    "@typescript-eslint/no-explicit-any": "error",
    "@typescript-eslint/ban-ts-comment": [
      "error",
      {
        "ts-ignore": true,
        "ts-nocheck": true,
        "ts-expect-error": "allow-with-description",
        minimumDescriptionLength: 16,
      },
    ],
    "no-empty": "error",
    "prefer-const": "error",
  },
};

export default typescriptChecks;
