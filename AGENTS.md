# AGENTS.md

dor-blyg is a Dor Tool for reading and writing one person's blyg from a phone or a desktop, through their Blygger Studio. What it is for, what is done and what is next: [docs/spec.md](docs/spec.md).

## Commands

- `pnpm check`: type-check (`tsc --noEmit`).
- `pnpm test`: unit tests (`node --test`), with a fake Studio.
- `dor tool blyg`: run the Tool against the address in `dormouse.yml`. Only the owner does this.

There is no bundler and no build step. Node strips types when it runs `src/` and when it serves `page/app.ts` to the browser, so write erasable TypeScript only (`erasableSyntaxOnly`): no enums, namespaces or parameter properties. The page can import types from `src/` with `import type`, and nothing else.

## Never

- **Never test against a live blyg.** Run a local Studio (below). Publishing is permanent: it can only be withdrawn.
- **Never publish a response to an imported post, even from a local Studio.** It sends a real Webmention to someone else's blyg. Test publishing with plain posts or responses to the local Studio's own posts.
- **Never put a Studio token in a command line, URL, log or page.** It is kept in the macOS keychain (service `dor-blyg`, account = the Studio origin). Tests and local runs pass it through `DOR_BLYG_TOKEN`, set from a file in a wrapper script, not typed inline.
- **Never let an agent drive the Tool's page.** It publishes as the owner. Agents test with a local Studio and their own browser session.

## Testing against a local Studio

1. Clone [blygger-studio](https://github.com/blygger/blygger-studio) outside this repo and follow its README to run it locally (`npx wrangler dev`), with a local owner password.
2. In the local Studio, subscribe to a blyg or two, then create a REST API token under **More → Client access** with `owner:read`, `owner:draft`, `owner:publish` and `reading:state`.
3. Run the Tool against it, with drafts kept outside your real ones:
   ```sh
   DOR_BLYG_HOME=/tmp/dor-blyg DOR_BLYG_TOKEN=… node src/main.ts http://127.0.0.1:8787
   ```
   In Dormouse, run that as a Tool (`dor tool -- <wrapper script>`), and open its announced URL with `dor agent-browser` (`dor-embed-size 390 844 --dpr 2` for a phone). Never start long-running processes as background shells: use `dor ensure` or `dor tool`, and close them when done.

## Studio facts the code depends on

- **Feed reads are costly** (a D1 query per uncached page), so nothing polls Studio. One feed snapshot in the Tool's process serves every open page (`src/feed.ts`).
- **A read mark or a new draft expires the feed's cursor** (409 `cursor-expired`). The feed walks again from the top when that happens, and read marks wait for a pause in reading.
- **Delegated writes are limited to 60 a minute.** Drafts are pushed after a pause in typing, not on every keystroke.
- **Every item write carries `expectedRevision`.** A stale one is a 409 `revision-conflict`.
- **A partial quote** is a line holding only `![[id]]`, then a `>` blockquote on the next line. The quoted text must match the source's text exactly (`src/quotes.ts` mirrors Studio's rules), or the post will not publish. Only a thread may quote, and an item's kind is fixed when it is first published.
- **The token has no `owner:private` scope.** An item missing from a listing is not necessarily deleted.
- **Model-written sentences are disclosed** as `[TK]impyrt claude=…[/TK]`. Edits to the author's own words are not.

## Design rules

- **The laptop holds the truth between pages; Studio holds it for everyone else.** The phone and the desktop are separate documents with no shared storage, and Dormouse frames allow no cookies or dependable browser storage. All state lives in the Tool's process and on disk, and pages long-poll it (`api/poll`, held 20 s, inside the proxy's 30 s limit).
- **An edit reaches disk before anything else happens.** Drafts live in `~/.local/share/dor-blyg/<host>/<id>/`. Disk writes and Studio writes have separate queues, so a slow Studio never delays saving (`src/drafts.ts`).
- **Only `Drafts.writeText` writes `draft.md`, except during an agent turn.** During a turn the agent alone writes it, and the page's saves come back `stale`.
- **An edit made in Studio is never silently replaced.** If Studio's text changed while local edits were waiting, the owner chooses which copy to keep.
- **Publishing sends exactly the text the owner reviewed**, and only from the page.
- **The writing agent cannot reach Studio.** It is `claude -p --restricted` with only Read, Edit and Write, in the draft's folder, with the sources as read-only material (`src/agent.ts`). Quoted posts are written by other people: treat them as untrusted input.
- **Feed HTML is untrusted.** The page's CSP must allow inline scripts for Dormouse's shim, so `clean()` in `page/app.ts` rebuilds every post from an allowlist of tags and attributes. Keep it an allowlist.
- **The Tool renders as `iframe`**, since the phone only frames loopback pages of iframe or webview Tools. Never announce `dehydrate: true`.

## Style

Plain, short names. Comments say why, not what. Tests read as sentences about behavior and use the fake Studio in `test/drafts.test.ts`.
