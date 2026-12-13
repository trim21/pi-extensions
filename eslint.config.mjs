import eslint from "@eslint/js";
import { defineConfig } from "eslint/config";
import eslintConfigPrettier from "eslint-config-prettier";
import erasableSyntaxOnly from "eslint-plugin-erasable-syntax-only";
import { importX } from "eslint-plugin-import-x";
import pluginPromise from "eslint-plugin-promise";
import simpleImportSort from "eslint-plugin-simple-import-sort";
import eslintPluginUnicorn from "eslint-plugin-unicorn";
import unusedImports from "eslint-plugin-unused-imports";
import tsEslint from "typescript-eslint";

const sortImport = {
  "simple-import-sort/imports": [
    "error",
    {
      groups: [
        [String.raw`^\u0000`], // Side effect imports.
        ["^node:"],
        ["^"],
        ["^@app/.*"],
        [String.raw`^\.`], // Relative imports.
      ],
    },
  ],
};

export default defineConfig(
  {
    ignores: [
      "dist/**",
      "coverage/**",
      "node_modules/**",
      "pixi.lock",
      ".pixi/**",
      ".husky/**",
      "*.swp",
      "**/__generated__/**",
      "**/generated/**",
      "test/fixtures/**",
      "src/bwrap/holder.js",
      "src/codemode/worker.js",
    ],
  },
  eslint.configs.recommended,
  pluginPromise.configs["flat/recommended"],
  ...tsEslint.configs.recommendedTypeChecked,
  ...tsEslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          defaultProject: "tsconfig.json",
          // tsconfig 只收 `bin/**/*.ts`；`bin/typescript-options.mjs` 是给 `node` 直接执行的
          // 独立脚本（不经编译），要显式纳入 project service 才能 lint 到它。
          allowDefaultProject: [
            "vitest.config.ts",
            "eslint.config.mjs",
            "bin/typescript-options.mjs",
          ],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  eslintPluginUnicorn.configs.recommended,
  {
    plugins: {
      "simple-import-sort": simpleImportSort,
      "unused-imports": unusedImports,
      "import-x": importX,
    },
  },
  {
    rules: {
      "import-x/no-duplicates": ["error", { "prefer-inline": true }],
      "@typescript-eslint/restrict-template-expressions": "off",
      "unicorn/import-style": "off",
      "unused-imports/no-unused-imports": "error",
      "no-new-object": "error",
      "no-console": "error",
      "no-new-wrappers": "error",
      "unicorn/no-null": "off",
      "unicorn/numeric-separators-style": "off",
      "unicorn/prevent-abbreviations": "off",
      "unicorn/better-regex": "error",
      "unicorn/prefer-ternary": "off",
      "unicorn/no-instanceof-array": "error",
      "unicorn/no-new-array": "error",
      "unicorn/no-new-buffer": "error",
      "unicorn/no-unnecessary-await": "error",
      "unicorn/throw-new-error": "off",
      "unicorn/no-useless-promise-resolve-reject": "error",
      "unicorn/prefer-string-starts-ends-with": "error",
      "unicorn/prefer-string-slice": "error",
      "unicorn/prefer-regexp-test": "error",
      "unicorn/prefer-module": "error",
      "unicorn/prefer-modern-math-apis": "error",
      "unicorn/prefer-includes": "error",
      "unicorn/name-replacements": "off",
      "unicorn/max-nested-calls": "off",
      "unicorn/no-break-in-nested-loop": "off",
      "unicorn/consistent-boolean-name": "off",
      "unicorn/no-computed-property-existence-check": "off",
      "unicorn/prefer-uint": "off",
      "unicorn/no-useless-else": "off",
      "unicorn/prefer-unicode-code-point-escapes": "off",
      "unicorn/no-top-level-side-effects": "off",
      "unicorn/consistent-class-member-order": "off",
      "unicorn/no-array-reduce": "off",
      "unicorn/prefer-uint8array-base64": "off",
      "unicorn/prefer-await": "off",
      "unicorn/no-useless-recursion": "off",
      "unicorn/prefer-iterator-to-array": "off",
      "unicorn/no-non-function-verb-prefix": "off",
      "unicorn/single-line-block-comment-style": "off",
      "unicorn/require-array-sort-compare": "off",
      "unicorn/no-unreadable-for-of-expression": "off",
      "unicorn/prefer-includes-over-repeated-comparisons": "off",
      // v77 把该规则放进 recommended：它要求 JSDoc 不写 ` * ` 前缀，与仓库统一的
      // JSDoc 风格冲突，autofix 会把全部文档注释重写成无星号样式。
      "unicorn/no-asterisk-prefix-in-documentation-comments": "off",
      // 把 `\u0000` 改写成 `\0` 这类「更短转义」纯属无意义改写，禁用。
      "unicorn/prefer-short-escape-sequences": "off",
      // v81 把该规则放进 recommended：它要求把 `\uFEFF`（BOM）、`\u0000`（talk 邮箱分隔符）
      // 这类转义提取成命名常量，但仓库里这些转义的出现位置少且语义已在注释里说明，提取是噪音。
      "unicorn/no-magic-escape-sequences": "off",
      // 合并相邻 guard 会把多分支判断并成超长条件（如 web/fetch.ts 的 mime 分支），
      // 且 autofix 后的条件顺序还会连带触发 prefer-simple-condition-first。
      "unicorn/prefer-combined-guards": "off",
      // 把三元挪进子表达式会把 lsp client 的 contentChanges 写成嵌套数组，反而更难读。
      "unicorn/prefer-minimal-ternary": "off",
      // 只被一个函数用到的模块级 type alias（`type X = Static<typeof xSchema>` 这类）刻意与它
      // 依赖的 schema / 数组常量放在一起；该规则要求把它们挪进函数体，会切散这种就近关系。
      "unicorn/prefer-smaller-scope": "off",
      // v80 把该规则放进 recommended：它要求把 options 对象前的可选位置参数并入 options
      // 对象，且「options 对象」的判定宽到把 `NodeJS.ProcessEnv` 这类索引签名类型也算上，
      // 按它重构只是机械改写内部签名（含 LspService 接口形状），没有可读性收益。
      "unicorn/prefer-options-parameter": "off",
      quotes: "off",
      "@typescript-eslint/quotes": "off",
      "n/no-missing-import": "off",
      "linebreak-style": ["error", "unix"],
      indent: "off",
      "array-element-newline": ["error", "consistent"],
      "array-bracket-newline": ["error", "consistent"],
      "promise/catch-or-return": ["error", { allowFinally: true }],
      "require-await": "off",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/require-await": "error",
      "@typescript-eslint/no-unnecessary-condition": "error",
      "@typescript-eslint/no-unsafe-enum-comparison": "off",
      "@typescript-eslint/restrict-plus-operands": ["error", { skipCompoundAssignments: false }],
      "@typescript-eslint/prefer-optional-chain": "off",
      "@typescript-eslint/no-floating-promises": ["error", { ignoreVoid: true }],
      "@typescript-eslint/object-curly-spacing": ["error", "always"], // 'import/consistent-type-specifier-style': ['error', 'prefer-top-level'],
      "@typescript-eslint/consistent-type-imports": [
        "error",
        {
          prefer: "type-imports",
          fixStyle: "separate-type-imports",
        },
      ],
      "@typescript-eslint/prefer-nullish-coalescing": "off",
      "@typescript-eslint/no-deprecated": "error",
      "@typescript-eslint/member-delimiter-style": [
        "error",
        {
          multiline: {
            delimiter: "semi",
            requireLast: true,
          },
          singleline: {
            delimiter: "semi",
            requireLast: false,
          },
          multilineDetection: "brackets",
        },
      ],
      ...sortImport,
      "@typescript-eslint/space-before-function-paren": "off",
      "@typescript-eslint/semi": ["error", "always"],
      semi: ["error", "always"],
      "comma-dangle": [
        "error",
        {
          arrays: "always-multiline",
          objects: "always-multiline",
          imports: "always-multiline",
          exports: "always-multiline",
          functions: "ignore",
        },
      ],

      "simple-import-sort/exports": "error",
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          args: "after-used",
          varsIgnorePattern: "_",
          destructuredArrayIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/strict-boolean-expressions": "off",
    },
  },
  {
    files: ["test/**/*", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-empty-function": "off",
      "@typescript-eslint/consistent-type-imports": ["error", { disallowTypeAnnotations: false }],
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-explicit-any": "off",
      "unicorn/prefer-event-target": "off",
      "unicorn/no-await-expression-member": "off",
      "unicorn/no-top-level-assignment-in-function": "off",
      ...sortImport,
    },
  },
  {
    files: ["**/*.cjs", "**/*.js", "**/*.mjs"],
    rules: {
      "@typescript-eslint/consistent-type-imports": "off",
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    // 独立脚本的输出就是 stdout（`bin/typescript-options.mjs` 打印初始化参数 JSON）。
    files: ["bin/*.mjs", "scripts/*.js", "scripts/*.mjs"],
    rules: {
      "no-console": "off",
    },
  },
  eslintConfigPrettier,
  {
    // eslint-config-prettier 把 curly 关掉了（大括号风格被它算作格式化问题），
    // 所以必须放在它之后重新打开：控制语句体一律写大括号，换行由 prettier 展开成多行。
    rules: {
      curly: ["error", "all"],
    },
  },
  erasableSyntaxOnly.configs.recommended,
);
