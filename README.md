# dor-blyg

A [Dor Tool](https://dor.tools) for reading and writing a [blyg](https://blygger.org) from a phone or a desktop. It talks to Blygger Studio's owner API, which stays the publisher and the source of truth.

```sh
pnpm install
dor tool blyg
```

The first run asks for a Studio token: **More → Client access**, REST API, with `owner:read`, `owner:draft`, `owner:publish`, and `reading:state`. It lasts 30 days and is kept in the macOS keychain. To use another blyg, change its address in `dormouse.yml`.

## How it works

- **Reading.** The Tool's process holds one feed snapshot for every open page and loads only on request: each Studio feed read is a costly D1 query. Tap a post for its actions, or select text to respond with that quote.
- **Writing.** A draft is saved under `~/.local/share/dor-blyg/` at once and pushed to Studio after a pause. An edit made in Studio meanwhile is shown as a conflict, never replaced. Publishing sends the text that was reviewed, and only from the page.
- **The agent.** Each message runs `claude -p --restricted` in the draft's folder with file tools only: no shell, network, or Studio access. It sees `draft.md` and `sources.md`, the exact text a quote must match. Sentences it composes are marked `[TK]impyrt claude=…[/TK]`, as Blygger asks.

## Develop

`pnpm check` and `pnpm test`. Never develop against a live blyg: run a local Studio and point the Tool at it.

```sh
DOR_BLYG_HOME=/tmp/dor-blyg DOR_BLYG_TOKEN=… node src/main.ts http://127.0.0.1:8787
```
