---
id: stack-typescript
title: "TypeScript"
summary: "The default for JavaScript application stacks, with guidance on compiler and lint configuration."
tags: ["stack", "typescript"]
updated: 2026-11-11
---
# TypeScript

TypeScript is DBA's default for JavaScript applications. Choose the language
and toolchain in the project guide.

---

## Version: pin 6.0 for now

- Install `typescript@~6.0`, never unpinned. npm `latest` is TypeScript 7 (the
  Go compiler), which has no programmatic API until 7.1, so typescript-eslint
  (peer `<6.1`) and ts-jest (peer `<7`) break beside it. `tsgo --noEmit` is
  fine as an optional fast type check.
- Moving to 7 is a recorded decision in `docs/DECISIONS.md` once
  typescript-eslint supports it. Review tsconfig for 6.0 deprecations before
  upgrading.

---

## Compiler and lint checks

Use the [TypeScript presets](../practices/README.md#typescript-checks) in
the project's compiler and ESLint configuration. Run both checks in CI.
TypeScript 6 defaults to strict mode. The explicit preset also applies it
when a framework's base config turns it off.

`strict: true` enables a bundle of checks:
- `strictNullChecks`: the most important one. Variables can't be `null` or `undefined` without explicitly handling it.
- `noImplicitAny`: no accidental `any` types from untyped parameters
- `strictFunctionTypes`: better function type checking
- And others

Follow the compiler diagnostic to the type or invariant the code needs.

---

## No `any`

If you know the type, use it. If you don't know the type yet, use `unknown` and narrow it:

```ts
// Bad
function processData(data: any) { ... }

// Better
function processData(data: unknown) {
  if (typeof data !== 'object' || !data) throw new Error('Expected object')
  // narrow and use
}
```

For a third-party library with incomplete types, wrap the call and return a
typed result. Keep any required lint exception scoped to the adapter.

---

## Infer types from schemas, don't duplicate

Zod schemas are the source of truth for types. Use `z.infer<>` rather than writing separate interfaces:

```ts
import { z } from 'zod'

const CreateUserSchema = z.object({
  email: z.email(), // Zod 4
  name: z.string().min(1),
})

// Don't write: interface CreateUserInput { email: string; name: string }
// Do this:
type CreateUserInput = z.infer<typeof CreateUserSchema>
```

Same for Prisma: the generated types are good. Don't write parallel interfaces that drift.

---

## `const` by default

```ts
// Default to const
const name = 'Alex'

// Use let only when reassignment is necessary
let total = 0
for (const item of items) {
  total += item.price
}
```

---

## Path aliases

Next.js configures `@/` as an alias to the project root. Use it rather than relative paths from deep in the tree:

```ts
// Instead of: import { prisma } from '../../../lib/prisma'
import { prisma } from '@/lib/prisma'
```

---

## Non-null assertion (`!`): use sparingly

The `!` assertion tells TypeScript "this won't be null, trust me." It's a lie you're making to the compiler. Use it only when you genuinely know something is non-null and TypeScript can't infer it:

```ts
// Usually fine: env var checked at startup
const apiKey = process.env.API_KEY!

// Dangerous: this might actually be null
const element = document.getElementById('root')!
```

Prefer guard clauses or optional chaining over `!` where possible.

---

## Discriminated unions

Useful for representing state machines or result types:

```ts
type Result<T> =
  | { ok: true; data: T }
  | { ok: false; error: string }

function fetchUser(id: string): Result<User> {
  // TypeScript narrows correctly on the `ok` field
}

const result = fetchUser('123')
if (result.ok) {
  console.log(result.data) // TypeScript knows this is User
} else {
  console.error(result.error) // TypeScript knows this is string
}
```

---

## Type vs interface

I generally use `type` for most things and `interface` for object shapes that need to be extended or implemented. In practice, the distinction rarely matters: pick one and be consistent within a codebase.

---

## tsconfig for Next.js

The `create-next-app` tsconfig is fine as a starting point. Things I usually add or verify:

```json
{
  "compilerOptions": {
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "paths": {
      "@/*": ["./*"]
    }
  }
}
```

`noUncheckedIndexedAccess` makes array indexing safer: `arr[0]` returns `T | undefined` rather than `T`. This catches more bugs but also requires more explicit checks. Worth it.

---

## Preferences

- `type` over `interface` for most things (personal preference, low stakes)
- `noUncheckedIndexedAccess: true` for new projects
- Keep types colocated with what they describe, not in a giant `types/index.ts`

*See also: [Zod](./zod.md)*
