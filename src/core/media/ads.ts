/**
 * Advertising helpers: platform rules, ad-copy checks, and carousel slide
 * composition as SVG (text is drawn as real text, not by the image model,
 * so it is always sharp and spelled correctly).
 */

export interface FieldRule {
  max: number;
  /** Platform's recommended length before text is truncated in feed. */
  recommended?: number;
  required?: boolean;
}

export interface PlatformSpec {
  label: string;
  fields: Record<string, FieldRule>;
  formats: Record<string, { width: number; height: number }>;
  maxHashtags?: number;
  carousel?: { min: number; max: number };
}

export const PLATFORMS: Record<string, PlatformSpec> = {
  google_search: {
    label: 'Google Search ad (responsive)',
    fields: { headline: { max: 30, required: true }, description: { max: 90, required: true }, path: { max: 15 } },
    formats: {},
  },
  meta: {
    label: 'Facebook / Instagram ad',
    fields: { primary_text: { max: 2200, recommended: 125, required: true }, headline: { max: 255, recommended: 40 }, description: { max: 255, recommended: 30 } },
    formats: { square: { width: 1080, height: 1080 }, portrait: { width: 1080, height: 1350 }, story: { width: 1080, height: 1920 }, landscape: { width: 1200, height: 628 } },
    carousel: { min: 2, max: 10 },
  },
  instagram: {
    label: 'Instagram post',
    fields: { caption: { max: 2200, recommended: 125, required: true } },
    formats: { square: { width: 1080, height: 1080 }, portrait: { width: 1080, height: 1350 }, story: { width: 1080, height: 1920 } },
    maxHashtags: 30,
    carousel: { min: 2, max: 20 },
  },
  linkedin: {
    label: 'LinkedIn sponsored content',
    fields: { intro_text: { max: 600, recommended: 150, required: true }, headline: { max: 200, recommended: 70 }, description: { max: 300, recommended: 100 } },
    formats: { landscape: { width: 1200, height: 627 }, square: { width: 1200, height: 1200 }, portrait: { width: 1080, height: 1350 } },
    carousel: { min: 2, max: 10 },
  },
  x: {
    label: 'X (Twitter) post',
    fields: { text: { max: 280, required: true } },
    formats: { landscape: { width: 1600, height: 900 }, square: { width: 1080, height: 1080 } },
  },
  tiktok: {
    label: 'TikTok ad',
    fields: { ad_text: { max: 100, required: true } },
    formats: { story: { width: 1080, height: 1920 } },
  },
  youtube: {
    label: 'YouTube video ad',
    fields: { headline: { max: 15, recommended: 15 }, long_headline: { max: 90 }, description: { max: 70 } },
    formats: { landscape: { width: 1920, height: 1080 }, story: { width: 1080, height: 1920 } },
  },
};

/** Claims that commonly get ads rejected or create legal risk unless substantiated. */
const RISKY: { re: RegExp; why: string }[] = [
  { re: /\bguarantee(d|s)?\b/i, why: 'guarantees need terms/substantiation' },
  { re: /(?<![\w#])(#1(?!\d)|no\.? ?1\b|number one\b|best in the world\b|world'?s best\b)/i, why: 'superlative claims need proof' },
  { re: /\b100\s?%/i, why: '"100%" claims need proof' },
  { re: /\b(cures?|heals?|treats? (?:acne|anxiety|depression|diabetes|cancer|pain|insomnia|arthritis|disease|illness|infections?))\b/i, why: 'health claims are restricted on most ad platforms' },
  { re: /\b(lose \d+ ?(lbs?|kg|pounds))\b/i, why: 'weight-loss claims are restricted' },
  { re: /\b(risk[- ]free|no risk)\b/i, why: '"risk-free" is often considered misleading' },
  { re: /\b(get rich|make \$?\d+[k]? (a|per) (day|week))\b/i, why: 'income claims are restricted' },
  { re: /\b(click here|click now)\b/i, why: 'vague CTAs perform poorly and some platforms discourage them' },
  { re: /\b(you|your) (are|look) (fat|old|ugly|broke)\b/i, why: 'personal-attribute targeting language violates Meta policy' },
];

export interface CopyCheck {
  field: string;
  text: string;
  length: number;
  max?: number;
  ok: boolean;
  notes: string[];
}

export function checkAdCopy(platform: string, fields: Record<string, string | string[]>): { platform: string; results: CopyCheck[]; summary: string } {
  const spec = PLATFORMS[platform];
  if (!spec) throw new Error(`Unknown platform "${platform}". Use one of: ${Object.keys(PLATFORMS).join(', ')}`);
  const results: CopyCheck[] = [];
  for (const [field, rule] of Object.entries(spec.fields)) {
    if (rule.required && fields[field] === undefined) {
      results.push({ field, text: '', length: 0, max: rule.max, ok: false, notes: ['required field is missing'] });
    }
  }
  for (const [field, value] of Object.entries(fields)) {
    const texts = Array.isArray(value) ? value : [value];
    const rule = spec.fields[field];
    texts.forEach((text, i) => {
      const name = texts.length > 1 ? `${field}[${i + 1}]` : field;
      const length = [...String(text)].length; // count emoji as one character
      const notes: string[] = [];
      let ok = true;
      if (!rule) notes.push(`"${field}" is not a standard field for ${spec.label} (${Object.keys(spec.fields).join(', ')})`);
      if (rule && length > rule.max) { ok = false; notes.push(`too long: ${length}/${rule.max} characters`); }
      else if (rule?.recommended && length > rule.recommended) notes.push(`over the recommended ${rule.recommended} characters — will be truncated in feed`);
      if (!String(text).trim()) { ok = false; notes.push('empty'); }
      for (const r of RISKY) if (r.re.test(text)) notes.push(`risky claim "${String(text).match(r.re)![0].trim()}": ${r.why}`);
      const tags = String(text).match(/#[\p{L}\d_]+/gu) ?? [];
      if (spec.maxHashtags && tags.length > spec.maxHashtags) { ok = false; notes.push(`${tags.length} hashtags (max ${spec.maxHashtags})`); }
      if (/[A-Z]{6,}/.test(String(text).replace(/#[^\s]+/g, ''))) notes.push('long ALL-CAPS words look spammy and may be rejected');
      if (/[!?]{2,}/.test(String(text))) notes.push('repeated punctuation (!!, ??) is disallowed on Google Ads');
      if (platform === 'google_search' && /\p{Extended_Pictographic}/u.test(String(text))) { ok = false; notes.push('emoji are not allowed in Google Search ads'); }
      results.push({ field: name, text: String(text), length, max: rule?.max, ok, notes });
    });
  }
  const failed = results.filter((r) => !r.ok).length;
  const warned = results.filter((r) => r.ok && r.notes.length).length;
  const lines = results.map((r) => `${r.ok ? (r.notes.length ? '⚠' : '✓') : '✗'} ${r.field} (${r.length}${r.max ? `/${r.max}` : ''}): ${r.notes.join('; ') || 'ok'}`);
  return { platform, results, summary: `${spec.label}: ${failed} failing, ${warned} with warnings, ${results.length - failed - warned} ok\n${lines.join('\n')}` };
}

// ------------------------------------------------------------ colours

export function parseColor(c: string): [number, number, number] {
  const s = c.trim().toLowerCase();
  const named: Record<string, string> = { white: '#ffffff', black: '#000000', red: '#ff0000', blue: '#0000ff', green: '#008000', yellow: '#ffff00', orange: '#ffa500', purple: '#800080', gray: '#808080', grey: '#808080', navy: '#000080', teal: '#008080' };
  const hex = named[s] ?? s;
  let m = /^#([0-9a-f]{3})$/.exec(hex);
  if (m) return [0, 1, 2].map((i) => parseInt(m![1][i] + m![1][i], 16)) as [number, number, number];
  m = /^#([0-9a-f]{6})/.exec(hex);
  if (m) return [0, 2, 4].map((i) => parseInt(m![1].slice(i, i + 2), 16)) as [number, number, number];
  m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(hex);
  if (m) return [+m[1], +m[2], +m[3]];
  throw new Error(`Unsupported colour "${c}" (use #rrggbb, #rgb, rgb(r,g,b) or a basic name)`);
}

/** WCAG 2.x contrast ratio (1–21). 4.5 is the minimum for normal text, 3 for large text. */
export function contrastRatio(a: string, b: string): number {
  const lum = (c: string) => {
    const [r, g, bl] = parseColor(c).map((v) => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

// ----------------------------------------------------------- carousel

export interface Brand {
  primary?: string;
  secondary?: string;
  text?: string;
  accent?: string;
  font?: string;
  logoDataUri?: string;
  name?: string;
}

export interface SlideInput {
  headline?: string;
  body?: string;
  cta?: string;
  /** data: URI of a background/hero image (already loaded by the caller). */
  imageDataUri?: string;
  layout?: 'image-top' | 'full-bleed' | 'text-only';
}

export interface ComposedSlide {
  svg: string;
  width: number;
  height: number;
  checks: string[];
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Greedy word wrap using an average glyph width estimate. */
export function wrapText(text: string, fontSize: number, maxWidth: number, maxLines: number): { lines: string[]; overflow: boolean } {
  const charW = fontSize * 0.56;
  const perLine = Math.max(4, Math.floor(maxWidth / charW));
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (next.length <= perLine) cur = next;
    else {
      if (cur) lines.push(cur);
      cur = w.length > perLine ? w.slice(0, perLine - 1) + '…' : w;
    }
  }
  if (cur) lines.push(cur);
  const overflow = lines.length > maxLines;
  if (overflow) {
    lines.length = maxLines;
    lines[maxLines - 1] = lines[maxLines - 1].replace(/.{0,1}$/, '…');
  }
  return { lines, overflow };
}

export function composeSlide(slide: SlideInput, index: number, total: number, size: { width: number; height: number }, brand: Brand = {}): ComposedSlide {
  const { width: W, height: H } = size;
  const primary = brand.primary ?? '#1f2a44';
  const secondary = brand.secondary ?? '#3b5bdb';
  const accent = brand.accent ?? '#ffd43b';
  const font = brand.font ?? 'Segoe UI, Helvetica, Arial, sans-serif';
  const layout = slide.layout ?? (slide.imageDataUri ? 'image-top' : 'text-only');
  const pad = Math.round(W * 0.07);
  const checks: string[] = [];
  const parts: string[] = [];

  // Background
  parts.push(`<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${esc(primary)}"/><stop offset="1" stop-color="${esc(secondary)}"/></linearGradient>` +
    `<linearGradient id="shade" x1="0" y1="0" x2="0" y2="1"><stop offset="0.35" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.78"/></linearGradient>` +
    `<clipPath id="imgclip"><rect x="0" y="0" width="${W}" height="${Math.round(H * 0.55)}"/></clipPath></defs>`);
  parts.push(`<rect width="${W}" height="${H}" fill="url(#bg)"/>`);

  let textTop: number;
  let textColor = brand.text ?? '#ffffff';
  // The darkest point behind the text, used for the contrast check.
  let behindText = primary;
  if (slide.imageDataUri && layout === 'full-bleed') {
    parts.push(`<image href="${slide.imageDataUri}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="xMidYMid slice"/>`);
    parts.push(`<rect width="${W}" height="${H}" fill="url(#shade)"/>`);
    textTop = Math.round(H * 0.58);
    textColor = brand.text ?? '#ffffff';
    behindText = '#2b2b2b'; // shade overlay guarantees at least this darkness
  } else if (slide.imageDataUri && layout === 'image-top') {
    parts.push(`<image href="${slide.imageDataUri}" x="0" y="0" width="${W}" height="${Math.round(H * 0.55)}" preserveAspectRatio="xMidYMid slice" clip-path="url(#imgclip)"/>`);
    textTop = Math.round(H * 0.55) + pad;
  } else {
    textTop = Math.round(H * 0.22);
  }

  const contrast = contrastRatio(textColor, behindText);
  if (contrast < 4.5) checks.push(`Text contrast is ${contrast}:1 (WCAG needs 4.5:1) — choose a darker background or lighter text.`);

  const headSize = Math.round(W * (layout === 'text-only' ? 0.085 : 0.068));
  const bodySize = Math.round(W * 0.04);
  const maxW = W - pad * 2;
  let y = textTop;
  if (slide.headline) {
    const { lines, overflow } = wrapText(slide.headline, headSize, maxW, 3);
    if (overflow) checks.push(`Headline is too long for slide ${index + 1}; it was cut to 3 lines.`);
    lines.forEach((l, i) => parts.push(`<text x="${pad}" y="${y + headSize * (i + 1)}" font-family="${esc(font)}" font-size="${headSize}" font-weight="700" fill="${esc(textColor)}">${esc(l)}</text>`));
    y += headSize * lines.length + Math.round(headSize * 0.5);
  }
  if (slide.body) {
    const remaining = Math.max(1, Math.floor((H - y - pad * 2.2) / (bodySize * 1.35)));
    const { lines, overflow } = wrapText(slide.body, bodySize, maxW, Math.min(6, remaining));
    if (overflow) checks.push(`Body text is too long for slide ${index + 1}; it was cut to ${Math.min(6, remaining)} lines.`);
    lines.forEach((l, i) => parts.push(`<text x="${pad}" y="${y + bodySize * 1.35 * (i + 1)}" font-family="${esc(font)}" font-size="${bodySize}" fill="${esc(textColor)}" fill-opacity="0.92">${esc(l)}</text>`));
    y += bodySize * 1.35 * lines.length;
  }
  if (slide.cta) {
    const ctaSize = Math.round(W * 0.038);
    const bw = Math.min(maxW, Math.round(slide.cta.length * ctaSize * 0.62 + ctaSize * 2));
    const bh = Math.round(ctaSize * 2.2);
    const by = H - pad - bh - Math.round(H * 0.03);
    const ctaText = contrastRatio('#111111', accent) >= contrastRatio('#ffffff', accent) ? '#111111' : '#ffffff';
    parts.push(`<rect x="${pad}" y="${by}" width="${bw}" height="${bh}" rx="${Math.round(bh / 2)}" fill="${esc(accent)}"/>`);
    parts.push(`<text x="${pad + bw / 2}" y="${by + bh / 2 + ctaSize * 0.35}" text-anchor="middle" font-family="${esc(font)}" font-size="${ctaSize}" font-weight="700" fill="${ctaText}">${esc(slide.cta)}</text>`);
    if (y > by - 10) checks.push(`Text on slide ${index + 1} overlaps the call-to-action button; shorten it.`);
  }
  // Brand logo / name and page dots
  if (brand.logoDataUri) {
    const ls = Math.round(W * 0.09);
    parts.push(`<image href="${brand.logoDataUri}" x="${W - pad - ls}" y="${pad * 0.6}" width="${ls}" height="${ls}" preserveAspectRatio="xMidYMid meet"/>`);
  } else if (brand.name) {
    parts.push(`<text x="${W - pad}" y="${pad}" text-anchor="end" font-family="${esc(font)}" font-size="${Math.round(W * 0.03)}" font-weight="700" fill="${esc(textColor)}" fill-opacity="0.9">${esc(brand.name)}</text>`);
  }
  if (total > 1) {
    const r = Math.round(W * 0.008);
    const gap = r * 3.2;
    const startX = W / 2 - ((total - 1) * gap) / 2;
    for (let i = 0; i < total; i++) {
      parts.push(`<circle cx="${Math.round(startX + i * gap)}" cy="${H - Math.round(pad * 0.45)}" r="${r}" fill="${esc(textColor)}" fill-opacity="${i === index ? 1 : 0.4}"/>`);
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${parts.join('')}</svg>`;
  return { svg, width: W, height: H, checks };
}

export function resolveFormat(platform: string | undefined, format: string | undefined): { width: number; height: number } {
  const ratio = /^(\d+)\s*[:x×]\s*(\d+)$/.exec(format ?? '');
  if (ratio) {
    const a = +ratio[1], b = +ratio[2];
    if (a > 100 && b > 100) return { width: a, height: b };
    return a >= b ? { width: 1080 * (a / b) > 1920 ? 1920 : Math.round(1080 * (a / b)), height: 1080 } : { width: 1080, height: Math.round(1080 * (b / a)) };
  }
  const spec = platform ? PLATFORMS[platform] : undefined;
  if (spec && format && spec.formats[format]) return spec.formats[format];
  const generic: Record<string, { width: number; height: number }> = {
    square: { width: 1080, height: 1080 },
    portrait: { width: 1080, height: 1350 },
    story: { width: 1080, height: 1920 },
    vertical: { width: 1080, height: 1920 },
    reel: { width: 1080, height: 1920 },
    landscape: { width: 1920, height: 1080 },
    widescreen: { width: 1920, height: 1080 },
  };
  if (format && generic[format.toLowerCase()]) return generic[format.toLowerCase()];
  if (spec) return Object.values(spec.formats)[0] ?? { width: 1080, height: 1080 };
  return { width: 1080, height: 1080 };
}
