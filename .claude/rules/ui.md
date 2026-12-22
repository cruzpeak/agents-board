---
paths:
  - "components/**"
  - "app/**/*.tsx"
  - "app/globals.css"
  - "DESIGN.md"
  - "tests/contrast.test.ts"
  - "e2e/design.spec.ts"
  - ".agents/skills/ui-sdk/**"
---

# Screens

- UI SDK is a pinned beta: `@ui-sdk/react` and `@ui-sdk/core` at the same exact version, no caret. Before using a component read `node_modules/@ui-sdk/react/docs/llms.txt`, its page there, and the `ui-sdk` skill. Import per component (`@ui-sdk/react/button`); there is no root import.
- Skip the skill's agent-bridge test: version 1 does not use the bridge. Update the skill files only with a UI SDK version bump, after comparing them with `node_modules/@ui-sdk/core/skills/ui-sdk`.
- The look follows `DESIGN.md`. Colours, spacing and radii are tokens in `app/globals.css`, used through Tailwind utilities (`bg-surface`, `text-ink-muted`) or our own `ao-` classes, never a raw colour. A person is a round glyph, an agent a rounded square.
- `tests/contrast.test.ts` and `e2e/design.spec.ts` guard the palette, the cascade order and forced colours. Extend them when you add a token or a control state.
- The action given to `useActionState` must keep its identity between renders. Otherwise, after a post without JavaScript, the server render retries forever and the request never finishes. So do not call `action.bind(null, slug)` in the component that uses `useActionState` or in its hooks: bind in a parent or Server Component and pass it down (`specs/features/members.md`).
- Forms work without scripts, which is why role lists are native checkboxes.
