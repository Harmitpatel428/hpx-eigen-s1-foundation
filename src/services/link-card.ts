import { esc, site } from './email.service';
import type { Firm } from './firm.service';

const WORDS = {
  en: 'Where is your file? See what happens next and what is needed from you.',
  hi: 'आपकी फ़ाइल कहाँ है? देखें कि आगे क्या होगा और आपसे क्या चाहिए।',
};

/** A page only for the robots of WhatsApp and similar apps; vercel.json sends them here. Visitors get the portal itself. */
export function linkCard(firm: Firm | null): string {
  const lang = firm?.portal.language ?? 'en', title = firm?.name ?? 'HPX EIGEN CRM', at = (path: string) => new URL(path, site()).href;
  const tags = { type: 'website', title, description: WORDS[lang], url: at(firm?.portalUrl ?? '/client-portal'), image: at(firm?.logoUrl ?? '/icon-512.png') };
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${esc(title)}</title><meta name="robots" content="noindex">`
    + Object.entries(tags).map(([name, value]) => `<meta property="og:${name}" content="${esc(value)}">`).join('') + '</head></html>';
}
