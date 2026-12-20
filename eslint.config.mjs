import nextPlugin from '@next/eslint-plugin-next'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

// Test tooling in e2e/ and tests/ reads process.env directly and uses the Auth secret key; nothing the app ships may
// import it. A later block that sets `no-restricted-imports` for a file REPLACES the earlier one for that file, so
// every block below that sets it repeats these.
const APP_PATTERNS = [
  { regex: '(^|/)e2e(/|$)', message: 'App code must not import from e2e/ (test tooling).' },
  { regex: '(^|/)playwright\\.config', message: 'App code must not import the Playwright config.' },
  { regex: '(^|/)tests(/|$)', message: 'App code must not import from tests/ (test tooling).' },
]

// What the agent side (API routes and lib/agent-auth) must never reach: the browser's cookie session, in any spelling. The
// regexes carry no `lib/` anchor, so a relative path (`../auth/dal`) and an alias (`@/lib/auth/dal`) are both caught, and
// `.js` or `.ts` endings are allowed for. `(^|/)supabase` does not match the package `@supabase/ssr` (its first segment is
// `@supabase`); that one has its own entry.
const FILE_END = '(\\.(js|ts|tsx|jsx))?$'
const COOKIE_SESSION = [
  { regex: `(^|/)auth(/|\\.|$)`, message: 'API code authenticates with authenticateAgent, never the cookie session: nothing under lib/auth (requireUser, the Supabase claims, the sign-in actions) is for it.' },
  { regex: '(^|/)supabase(/|$)', message: 'API code authenticates with authenticateAgent, never the Supabase cookie session (lib/supabase).' },
  { regex: '^@supabase(/|$)', message: 'API code never uses a Supabase client: it authenticates with authenticateAgent.' },
  {
    regex: `(^|/)([a-z0-9-]+-)?(actions|loaders|commands)${FILE_END}`,
    message: 'Server actions, loaders and commands call requireUser() (the cookie session): they are for the browser, not for API routes.',
  },
  { regex: '^next/dist/', message: 'API code never imports Next internals: it takes a Request and returns a Response.' },
  { regex: `^next/headers${FILE_END}`, message: 'API routes never read cookies or headers through next/headers: they authenticate with authenticateAgent(request).' },
]

// The same list for `import()` and `require()`, which `no-restricted-imports` does not see. Regex sources are written for
// esquery's `/.../` literal, where a slash is escaped.
const esqueryRegex = (regex) => `/${regex.replace(/\//g, '\\/')}/`
const API_SYNTAX = [
  ...COOKIE_SESSION.flatMap(({ regex, message }) => [
    { selector: `ImportExpression[source.value=${esqueryRegex(regex)}]`, message },
    { selector: `CallExpression[callee.name='require'][arguments.0.value=${esqueryRegex(regex)}]`, message },
  ]),
  {
    selector: "ImportExpression:not([source.type='Literal'])",
    message: 'API code imports statically: a computed import() could reach the cookie session without lint seeing it.',
  },
  {
    selector: "CallExpression[callee.name='require']:not([arguments.0.type='Literal'])",
    message: 'API code imports statically: a computed require() could reach the cookie session without lint seeing it.',
  },
  {
    selector: "MemberExpression[property.name='cookies']",
    message: 'API code never reads cookies (request.cookies, NextRequest.cookies): the agent API takes the Authorization header only.',
  },
  {
    selector: "Literal[value=/^cookies?$/i]",
    message: 'API code never reads cookies or the Cookie header: the agent API takes the Authorization header only.',
  },
  {
    selector: "ObjectPattern > Property[key.name='cookies']",
    message: 'API code never reads cookies (const { cookies } = request): the agent API takes the Authorization header only.',
  },
]

// The browser side never accepts a token (decision 40) and never uses the agent API's code: the same rule for import() and
// require() as for static imports.
const BROWSER_AGENT = [
  {
    regex: '(^|/)agent-auth(/|$)',
    message: "The browser's paths never accept a token (decision 40): lib/agent-auth is for the agent API only.",
  },
  {
    regex: '(^|/)agent-api(/|$)',
    message: "The browser's paths never use the agent API's code (decision 40): lib/agent-api is for /api/v1/ and /api/mcp only.",
  },
]

export default [
  {
    ignores: [
      'node_modules/**',
      '.next/**',
      'next-env.d.ts',
      'coverage/**',
      'playwright-report/**',
      'test-results/**',
      '.vercel/**',
      'spike/**',
      'docs/**',
      '.claude/**',
      '.agents/**',
    ],
  },
  ...tseslint.configs.recommended,
  nextPlugin.configs['core-web-vitals'],
  reactHooks.configs.flat.recommended,
  {
    files: ['app/**', 'lib/**', 'components/**', 'proxy.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: APP_PATTERNS }],
    },
  },
  {
    // The two kinds of sign-in stay apart (specs/features/agents.md, "Two sign-ins"). The agent side (the API routes, lib/agent-auth and
    // lib/agent-api, the REST frame and commands) takes a bearer token and never the browser's cookie session.
    files: ['app/**/api/v1/**', 'app/**/api/mcp/**', 'lib/agent-auth/**', 'lib/agent-api/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [...APP_PATTERNS, ...COOKIE_SESSION] }],
      'no-restricted-syntax': ['error', ...API_SYNTAX],
    },
  },
  {
    // The browser side never accepts a token (decision 40): every page, the root files of app/, the health route, the browser's
    // own API, components, and all of lib/ except the agent side itself (lib/agent-auth, lib/agent-api) and lib/agent-tokens/data.ts
    // (the owner's functions, which may use the token's format and hash).
    files: ['app/*.tsx', 'app/(app)/**', 'app/sign-in/**', 'app/no-access/**', 'app/api/health/**', 'app/api/web/**', 'components/**', 'lib/**'],
    ignores: ['lib/agent-auth/**', 'lib/agent-api/**', 'lib/agent-tokens/data.ts', 'app/**/api/v1/**', 'app/**/api/mcp/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...APP_PATTERNS, ...BROWSER_AGENT.map(({ regex, message }) => ({ regex, message }))],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...BROWSER_AGENT.flatMap(({ regex, message }) => [
          { selector: `ImportExpression[source.value=${esqueryRegex(regex)}]`, message },
          { selector: `CallExpression[callee.name='require'][arguments.0.value=${esqueryRegex(regex)}]`, message },
        ]),
        // A template literal or a computed source could reach the agent side without lint seeing where it goes.
        {
          selector: "ImportExpression:not([source.type='Literal'])",
          message: "The browser's paths import statically or with a string literal: a computed import() could reach lib/agent-auth or lib/agent-api without lint seeing it.",
        },
        {
          selector: "CallExpression[callee.name='require']:not([arguments.0.type='Literal'])",
          message: "The browser's paths import statically or with a string literal: a computed require() could reach lib/agent-auth or lib/agent-api without lint seeing it.",
        },
      ],
    },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
]
