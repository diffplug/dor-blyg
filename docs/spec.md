# dor-blyg: what it is for, and where it stands

## Goals

dor-blyg is a client for one person's blyg: reading their feed and writing posts. It runs as a Dor Tool on their laptop, and Dormouse shows it full-screen on their phone. Everything goes through their own Blygger Studio, so others read the posts as ordinary blyg posts.

1. **Reading without chrome.** Studio's reading view has too much around the posts, and on a phone screen space matters most. The feed is full-bleed: posts edge to edge, a small byline, and controls that stay out of the way.
2. **Writing in conversation with an agent.** Responding to someone else's post means deciding what to quote and what to leave out, which is tedious, especially on a phone. A coding agent edits the draft in conversation: it picks quotes that match the source exactly, says what it cut, and changes what the author asks.
3. **Built for a laptop that is usually awake.** The Tool runs on the laptop. When the laptop is off, the owner uses Studio directly, so dor-blyg does not need to work offline.

## Non-goals

- **Other users.** It is for the blyg's owner: the Dor Tool publishes as them.
- **Replacing Studio.** Studio stays the publisher and the source of truth, and its other features stay there.
- **Its own storage of posts.** Drafts are kept on the laptop only until Studio has them.

## Done

Built, and checked against a local Studio (0.75.0) in a phone-sized and a desktop-sized browser:

- **Reading:** the full-bleed feed, paging, folding long posts, an unread filter, and read marks sent in batches.
- **Responding:** tap a post and Respond, or select text and "Respond with quote".
- **Drafts:** saved on the laptop at once and pushed to Studio after a pause. Edits on two screens at once, and edits made in Studio meanwhile, are both handled without losing text.
- **The agent:** a chat under the draft with suggestion chips ("Pick the quotes", "What should I quote?", "Proofread"), live edits, stop, and undo of each turn. Quotes that don't match their source are flagged, and publishing them is blocked.
- **Publishing:** preview through Studio, a review sheet, publish or delete.
- **Setup:** pasting a Studio token, which is kept in the macOS keychain. The page asks for a new one when it expires (tokens last 30 days).
- **Tests:** quote matching, draft saving and conflicts, slow and unreachable Studio, token expiry, the agent's hold on a draft, and the feed's cursor walk.

## Built but not yet tested

- **On a real phone through Dormouse.** Only a phone-sized desktop browser so far. The on-screen keyboard and text selection inside the frame are the likeliest problems.
- **Publishing a response to someone else's post.** Deliberately untested, since it sends a real Webmention. The first real response will be the test.
- **Long use:** a 30-day token expiring mid-draft, and the feed after weeks of reading.

## Later

Roughly in order of likely value. None is committed to.

- **Drafts from your work:** start a post from what the owner has been working on, such as a repo, a session or notes, with the same agent and chat.
- **Image upload** from the phone.
- **A local-first desk:** keep more of the blyg on the laptop for searching and writing offline. Low value while the laptop is usually awake and drafts already survive Studio being down.
- **Studio features not yet here:** hoppers, thumbs, managing subscriptions, change notes when republishing.
- **Keeping the feed on refresh:** fetch only what is new instead of rebuilding the snapshot.
- **Repo housekeeping:** choose a license, and stop defaulting to the author's blyg address in `src/main.ts` and `dormouse.yml`.
