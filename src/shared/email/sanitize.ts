// HTML email sanitizing and the sandboxed iframe document. Renderer-safe: pure string functions.
//
// Layers (the iframe is the real barrier; the sanitizer is defense in depth):
// 1. sanitizeEmailHtml() strips scripts, frames, objects, forms, meta/base/link, event handlers and
//    javascript:/vbscript:/data: (non-image) URLs.
// 2. emailSrcDoc() wraps it in a document with its own CSP: default-src 'none' (no scripts, fonts,
//    connections or frames), inline styles only, and images only from data: unless remote images are
//    allowed. Remote images (tracking pixels) are therefore blocked by default.
// 3. The page shows it in <iframe sandbox="allow-popups allow-popups-to-escape-sandbox"> (no
//    allow-scripts, no allow-same-origin), and links open in the default browser.

const DROP_WITH_CONTENT = 'script|iframe|frame|frameset|object|embed|applet|svg|math|template|noembed|noframes|title|xml'
const DROP_TAG_ONLY = 'link|meta|base|form|input|button|textarea|select|option|isindex|keygen|param|source|track|audio|video|portal'
const URL_ATTRS = /^(href|src|background|poster|action|formaction|xlink:href|lowsrc|dynsrc|cite|longdesc)$/i

function safeUrl(value: string): boolean {
  const v = value.replace(/[\u0000- \u007f]+/g, '').toLowerCase()
  if (/^(javascript|vbscript|livescript|file|about|blob|filesystem):/.test(v)) return false
  if (v.startsWith('data:')) return /^data:image\/(png|gif|jpe?g|webp|bmp);/.test(v)
  return true
}

function cleanTag(tag: string): string {
  const m = /^<([a-zA-Z][\w:-]*)([\s\S]*?)(\/?)>$/.exec(tag)
  if (!m) return ''
  const [, name, attrs, selfClose] = m
  const kept: string[] = []
  const re = /([^\s"'>\/=]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/g
  let a: RegExpExecArray | null
  while ((a = re.exec(attrs))) {
    const attr = a[1].toLowerCase()
    const raw = a[2] ?? ''
    const value = raw.replace(/^["']|["']$/g, '')
    if (attr.startsWith('on') || attr === 'srcdoc' || attr === 'srcset' || attr === 'formaction' || attr === 'http-equiv') continue
    if (URL_ATTRS.test(attr) && !safeUrl(value)) continue
    if (attr === 'style' && /expression\s*\(|javascript:|behavior\s*:|-moz-binding/i.test(value)) continue
    kept.push(raw ? `${a[1]}=${raw.startsWith('"') || raw.startsWith("'") ? raw : `"${raw.replace(/"/g, '&quot;')}"`}` : a[1])
  }
  return `<${name}${kept.length ? ' ' + kept.join(' ') : ''}${selfClose ? ' /' : ''}>`
}

/** Remove active content from an HTML email. */
export function sanitizeEmailHtml(html: string): string {
  let s = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<!doctype[^>]*>/gi, '').replace(/<\?[\s\S]*?\?>/g, '')
  s = s.replace(new RegExp(`<(${DROP_WITH_CONTENT})\\b[\\s\\S]*?<\\/\\1\\s*>`, 'gi'), '')
  s = s.replace(new RegExp(`<\\/?(${DROP_WITH_CONTENT}|${DROP_TAG_ONLY})\\b[^>]*>`, 'gi'), '')
  // Re-write every remaining tag with only safe attributes.
  s = s.replace(/<[a-zA-Z][^>]*>/g, cleanTag)
  // CSS: no @import, no javascript: urls.
  s = s.replace(/@import[^;]*;?/gi, '').replace(/url\(\s*['"]?\s*javascript:[^)]*\)/gi, 'none')
  return s
}

/** Count remote images (img src / CSS url()) so the page can offer "Load images". */
export function countRemoteImages(html: string): number {
  return (html.match(/<img\b[^>]*\ssrc\s*=\s*["']?\s*https?:/gi)?.length ?? 0) + (html.match(/url\(\s*['"]?\s*https?:/gi)?.length ?? 0)
}

/** A complete document for the sandboxed iframe's srcdoc, with its own CSP. */
export function emailSrcDoc(sanitizedHtml: string, opts: { remoteImages?: boolean } = {}): string {
  const img = opts.remoteImages ? "data: https: http:" : 'data:'
  const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src ${img}; font-src data:; form-action 'none'; base-uri 'none'`
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    '<base target="_blank">' +
    '<style>html,body{margin:0;padding:12px;background:#fff;color:#202124;font:14px/1.45 "Segoe UI",system-ui,sans-serif;word-wrap:break-word}img{max-width:100%;height:auto}</style>' +
    `</head><body>${sanitizedHtml}</body></html>`
  )
}
