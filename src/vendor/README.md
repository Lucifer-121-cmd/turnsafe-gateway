# TOML parser

The Codex configuration editor uses source ranges from the TOML 1.0 parser in [toml-eslint-parser 0.10.0](https://www.npmjs.com/package/toml-eslint-parser/v/0.10.0). The [MIT license](../../licenses/toml-eslint-parser.txt) is included. Only the parser and its internal helpers are bundled. ESLint integrations and build tools are excluded from the runtime.

To reproduce `toml.cjs`, extract the npm tarball (SHA-256 `78151d201ed9c036c21a907a09ce1768fd2b4896c9ecfe746753c347c56f5142`) and run the following inside its `package` folder with esbuild 0.25.12. Copy the resulting file here.

```sh
esbuild lib/toml-parser/index.js --platform=node --format=cjs --target=node24 --bundle \
  --banner:js='// toml-eslint-parser 0.10.0 · see licenses/toml-eslint-parser.txt' \
  --outfile=toml.cjs
```
