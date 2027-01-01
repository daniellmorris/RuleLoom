# Build and publish the documentation

The site uses Zensical, the same static documentation generator as Declarack.
Edit the Markdown under `docs/` and update `mkdocs.yml` when adding a
navigation entry.

```sh
python3 -m venv .docs-build/venv
source .docs-build/venv/bin/activate
python -m pip install -r docs/requirements.txt
zensical serve
```

Run `zensical build --clean --strict` before opening a pull request. The
generated files go to `.docs-build/site/`.

The [documentation workflow](https://github.com/daniellmorris/RuleLoom/blob/main/.github/workflows/docs.yml)
builds the docs and browser demo on pull requests and pushes to `main`. Publishing uses a
dedicated write-enabled deploy key for the
[personal website repository](https://github.com/daniellmorris/daniellmorris.github.io).
Store the private key as the RuleLoom Actions secret `RULELOOM_SITE_DEPLOY_KEY`,
then run the **Documentation and demo** workflow on `main`. The workflow updates
`public/ruleloom/docs/` and `public/ruleloom/demo/` in the website repository.
Its Pages workflow serves the [docs](https://daniellmorris.com/ruleloom/docs/)
and [demo](https://daniellmorris.com/ruleloom/demo/).

Build the demo with `npm run build:demo --workspace rule-loom-editor` after
installing the [WebAssembly toolchain](BROWSER_SIMULATOR.md#build-and-run).
The bundle is generated in `.docs-build/demo/` for the `/ruleloom/demo/` subpath.
