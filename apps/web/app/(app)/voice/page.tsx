/**
 * Manifest 12.4, screen 4. The style card as human-readable settings.
 * Every field is overridable and an override is permanent, not a suggestion.
 */
import { STYLE_MIN_CORPUS, StyleCardSchema, StyleOverridesSchema } from '@mailtriage/contracts';
import { requireMailbox } from '@/lib/mailbox';
import { withUser } from '@/lib/db';
import { VoiceEditor } from '@/components/voice-editor';

export const dynamic = 'force-dynamic';

export default async function VoicePage() {
  const mailbox = await requireMailbox();

  const profile = await withUser(async (tx) => {
    const [row] = await tx<
      { version: number; corpus_size: number; style_card: unknown; user_overrides: unknown }[]
    >`
      select version, corpus_size, style_card, user_overrides
        from style_profile where mailbox_id = ${mailbox.id} and is_active`;
    return row ?? null;
  });

  const card = profile ? StyleCardSchema.safeParse(profile.style_card) : null;
  const overrides = profile ? StyleOverridesSchema.safeParse(profile.user_overrides ?? {}) : null;

  return (
    <div className="h-[calc(100vh-49px)] overflow-y-auto p-5">
      <header className="mb-4 space-y-1">
        <h1 className="text-sm font-medium text-neutral-100">Voice</h1>
        <p className="text-xs text-neutral-400">
          Measured from your sent mail. The role and industry settings are priors; where they
          disagree with what you actually write, what you write wins.
        </p>
        {profile && profile.corpus_size < STYLE_MIN_CORPUS ? (
          <p className="rounded border border-amber-900 bg-amber-950/40 p-2 text-xs text-amber-200">
            Only {profile.corpus_size} sent messages were usable, below the {STYLE_MIN_CORPUS}
            {' '}needed to measure a voice. Drafts currently follow the role archetype alone and
            will improve as you send more mail.
          </p>
        ) : null}
      </header>

      <VoiceEditor
        mailboxId={mailbox.id}
        roleArchetype={mailbox.role_archetype}
        industry={mailbox.industry}
        version={profile?.version ?? null}
        corpusSize={profile?.corpus_size ?? 0}
        card={card?.success ? card.data : null}
        overrides={overrides?.success ? overrides.data : {}}
      />
    </div>
  );
}
