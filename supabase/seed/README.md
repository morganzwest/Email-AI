# Seed data

There is no committed seed for a real mailbox, and there never will be: the
fixture corpus in `apps/worker/test/fixtures` is entirely synthetic, and
**no real mail goes in the repository or in CI** (manifest 13.2).

To develop against data, connect a mailbox through the normal OAuth flow in a
development tenant. The bootstrap task builds the folder tree, backfills the
window, and profiles the taxonomy from whatever is actually there.
