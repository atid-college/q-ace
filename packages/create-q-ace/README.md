# create-q-ace

Sets up a [Q-Ace](https://www.npmjs.com/package/q-ace) test project: YAML test cases compiled once by an LLM into plain Playwright code.

Needs Node.js 22.13 or newer.

```
npm create q-ace@latest
```

A setup wizard opens in your browser: choose a project folder, and it installs Q-Ace and Playwright there, downloads the browsers and creates the project files.

Tick the demo shop (or pass `--demo`) to get a small local web shop to try Q-Ace on. Its ready-made example tests are a separate tick (`--examples`), so the project can stay clean.

In the terminal instead:

```
npm create q-ace@latest my-tests -- --browsers all --agent claude --yes
```

`npm create q-ace@latest -- --help` lists the options. Running it again on the same folder updates Q-Ace there; your files are never overwritten.

MIT license. The demo shop's photos are from Unsplash, under the [Unsplash License](https://unsplash.com/license).
