# POM-lite example

A small demo shop (`app/server.mjs`, no dependencies) with `"codeStyle": "pom"` in `q-ace.config.json`. No API key is needed.

Run from this folder, after `npm install` and `npm run build` at the repository root.

Run the tests (Playwright starts the demo app by itself):

```
npx playwright test
```

To compile again after editing `suites/shop.yaml`, start the app in a second terminal, because compiling checks every step in a real browser:

```
node app/server.mjs
```

```
npx q-ace compile
```

Generated code:

- `tests/generated/pages/`: one class per page (`LoginPage`, `ProductsPage`, `CartPage`), locators only.
- `tests/generated/shop.spec.ts` and `shop.flows.ts`: the steps, actions and assertions.
