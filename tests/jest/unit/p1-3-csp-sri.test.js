/**
 * [P1-3] Contract tests for CSP hardening + SRI.
 *
 * These pin the artifact expectations rather than runtime behavior:
 *   - every CDN <script> tag carries integrity= + crossorigin=
 *   - no HTML page still contains an inline <script>...</script> block
 *   - nginx.production.conf CSP no longer has 'unsafe-inline' on script-src
 *   - helmet CSP no longer has 'unsafe-eval' in dev mode
 *
 * If a future change re-introduces inline scripts or unsafe-* on the
 * script-src directive, these tests fail loudly.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../../..');
function read(p) {
    return fs.readFileSync(path.resolve(REPO_ROOT, p), 'utf8');
}

// [B-017] HTML pages moved to frontend-html/ during Sprint 10 PR-5
// (B-002 directory mount fix). login.html was also relocated from
// public/ into frontend-html/ at the same time.
const HTML_PAGES = [
    'frontend-html/index.html',
    'frontend-html/admin.html',
    'frontend-html/about.html',
    'frontend-html/documentation.html',
    'frontend-html/login.html'
];

// [B-017] DOMPurify moved from cdn.jsdelivr.net to self-hosted (see
// public/libs/dompurify/purify.min.js) in commit dated 2026-05-25. The
// CDN <script src=…cdn.jsdelivr.net…> tag no longer exists in HTML and
// the SRI contract on it is moot; instead we assert the self-hosted tag
// is present (no external load means SRI is intrinsically irrelevant —
// the integrity is the local file itself).
describe('[P1-3] DOMPurify self-hosted (no CDN, no SRI needed)', () => {
    test.each([
        'frontend-html/index.html',
        'frontend-html/admin.html',
        'frontend-html/login.html'
    ])('%s — loads DOMPurify from local public/libs/dompurify', (file) => {
        const html = read(file);
        const localTag = html.match(
            /<script[^>]*src="public\/libs\/dompurify\/purify\.min\.js[^"]*"[^>]*>/i
        );
        expect(localTag).toBeTruthy();
    });

    test('no HTML page in repo loads a script from cdn.jsdelivr.net (self-hosted policy)', () => {
        // Parse every <script src=…> and inspect its hostname via URL().
        // Avoids both the unanchored-regex CodeQL warning AND the
        // incomplete-url-substring-sanitization warning — we're doing
        // proper URL parsing, exact hostname equality.
        const FORBIDDEN_HOST = 'cdn.jsdelivr.net';
        const violations = [];
        for (const file of HTML_PAGES) {
            const html = read(file);
            const tags = html.match(/<script\b[^>]*\bsrc="([^"]+)"/gi) || [];
            for (const tag of tags) {
                const m = tag.match(/src="([^"]+)"/i);
                if (!m) continue;
                const src = m[1];
                if (!src.startsWith('http://') && !src.startsWith('https://')) continue;
                let host;
                try { host = new URL(src).hostname.toLowerCase(); }
                catch (_) { continue; }
                if (host === FORBIDDEN_HOST) {
                    violations.push(`${file}: ${src}`);
                }
            }
        }
        expect(violations).toEqual([]);
    });

    test('no CDN <script> tag in repo is missing integrity= (still applies if a CDN re-introduced)', () => {
        const violations = [];
        for (const file of HTML_PAGES) {
            const html = read(file);
            const cdnTags = html.match(/<script[^>]*src="https:\/\/[^"]+"[^>]*>/gi) || [];
            for (const tag of cdnTags) {
                if (!/integrity=/.test(tag)) {
                    violations.push(`${file}: ${tag}`);
                }
            }
        }
        expect(violations).toEqual([]);
    });
});

describe('[P1-3] inline <script> blocks have been extracted', () => {
    test.each(HTML_PAGES)('%s — has no inline <script>...</script> block', (file) => {
        const html = read(file);
        // matchAll avoids stateful regex iteration (and avoids triggering
        // false-positive hooks that scan for the literal `.exec(` token).
        const inlineScripts = [];
        const matches = Array.from(html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi));
        for (const m of matches) {
            const attrs = m[1] || '';
            const body = m[2] || '';
            if (/\bsrc\s*=/.test(attrs)) continue;
            if (/\btype\s*=\s*"(?:application\/json|application\/ld\+json)"/i.test(attrs)) continue;
            if (body.trim().length === 0) continue;
            inlineScripts.push(body.trim().slice(0, 100));
        }
        expect(inlineScripts).toEqual([]);
    });
});

describe('[P1-3] nginx production CSP no longer permits unsafe-inline on script-src', () => {
    // [B-012] moved to nginx-config/; [R-30] /uk*-локации подставлены из uk-locations.infrasafe.conf.
    const nginxConf = require('../helpers/nginxConfig').readEdgeConfig('nginx.production.conf');

    test('Content-Security-Policy header exists in https server block', () => {
        expect(nginxConf).toMatch(/add_header\s+Content-Security-Policy\s+"[^"]+"/);
    });

    test('script-src does NOT include unsafe-inline or unsafe-eval', () => {
        const cspMatch = nginxConf.match(
            /add_header\s+Content-Security-Policy\s+"([^"]+)"/
        );
        expect(cspMatch).toBeTruthy();
        const csp = cspMatch[1];

        const scriptSrcMatch = csp.match(/script-src([^;]+);/);
        expect(scriptSrcMatch).toBeTruthy();
        const scriptSrc = scriptSrcMatch[1];

        expect(scriptSrc).not.toMatch(/'unsafe-inline'/);
        expect(scriptSrc).not.toMatch(/'unsafe-eval'/);
    });

    // [B-017] cdn.jsdelivr.net removed from script-src on 2026-05-25 once
    // DOMPurify went self-hosted. The CSP must NOT re-introduce it without
    // a matching <script src> review.
    test('script-src does NOT allow cdn.jsdelivr.net (self-hosted DOMPurify policy)', () => {
        const cspMatch = nginxConf.match(
            /add_header\s+Content-Security-Policy\s+"([^"]+)"/
        );
        const scriptSrc = cspMatch[1].match(/script-src([^;]+);/)[1];
        // Tokenize the directive, parse the http/https sources as URLs
        // and check exact hostname. Avoids CodeQL's URL-substring
        // sanitisation warning — same reasoning as the HTML scan above.
        const FORBIDDEN_HOST = 'cdn.jsdelivr.net';
        const tokens = scriptSrc.split(/\s+/).filter(Boolean);
        const allowedHosts = [];
        for (const tok of tokens) {
            if (!tok.startsWith('http://') && !tok.startsWith('https://')) continue;
            try { allowedHosts.push(new URL(tok).hostname.toLowerCase()); }
            catch (_) { /* ignore non-URL tokens */ }
        }
        expect(allowedHosts).not.toContain(FORBIDDEN_HOST);
    });

    // [1A-FU-S-L1] fonts.googleapis.com serves CSS, not JS, so it has
    // no business being in script-src.
    test('script-src does NOT list fonts.googleapis.com (style-only origin)', () => {
        const cspMatch = nginxConf.match(
            /add_header\s+Content-Security-Policy\s+"([^"]+)"/
        );
        const scriptSrc = cspMatch[1].match(/script-src([^;]+);/)[1];
        expect(scriptSrc).not.toMatch(/fonts\.googleapis\.com/);
    });

    test('style-src still allows fonts.googleapis.com (CSS source)', () => {
        const cspMatch = nginxConf.match(
            /add_header\s+Content-Security-Policy\s+"([^"]+)"/
        );
        const styleSrc = cspMatch[1].match(/style-src([^;]+);/)[1];
        expect(styleSrc).toMatch(/fonts\.googleapis\.com/);
    });

    // [1A-FU-S-M2] CSP violations are POSTed to /api/csp-report so
    // bypass / misconfig is observable instead of silent.
    test('CSP includes report-uri pointing at the API endpoint', () => {
        const cspMatch = nginxConf.match(
            /add_header\s+Content-Security-Policy\s+"([^"]+)"/
        );
        expect(cspMatch[1]).toMatch(/report-uri\s+\/api\/csp-report/);
    });

    // [1A-FU2-S-M4] object-src 'none' blocks <object>/<embed>/<applet> —
    // default-src 'self' alone would still allow self-hosted plugin
    // objects. Defence-in-depth against legacy Flash-style vectors.
    test('CSP includes object-src \'none\' in both server-level and html-location blocks', () => {
        const cspMatches = nginxConf.match(
            /add_header\s+Content-Security-Policy\s+"[^"]+"/g
        );
        expect(cspMatches).toBeTruthy();
        // server-level + html location → at least 2 occurrences.
        expect(cspMatches.length).toBeGreaterThanOrEqual(2);
        for (const csp of cspMatches.slice(0, 2)) {
            expect(csp).toMatch(/object-src\s+'none'/);
        }
    });

    // [1A-FU2-S-M5] report-to + Report-To header — the modern Reporting
    // API replacement for deprecated report-uri. Both kept for transition.
    test('CSP includes report-to directive alongside report-uri', () => {
        const cspMatch = nginxConf.match(
            /add_header\s+Content-Security-Policy\s+"([^"]+)"/
        );
        expect(cspMatch[1]).toMatch(/report-to\s+csp/);
    });

    test('Report-To header is emitted with the csp group + /api/csp-report endpoint', () => {
        expect(nginxConf).toMatch(/add_header\s+Report-To\s+'\{"group":"csp"/);
        expect(nginxConf).toMatch(/"url":"\/api\/csp-report"/);
    });
});

describe('[P1-3] helmet CSP no longer carries unsafe-eval anywhere', () => {
    const serverJs = read('src/server.js');

    test('the helmet block contains no unsafe-eval', () => {
        // Trim to the helmet() invocation to avoid matching comments
        // elsewhere in the file. The block is bounded by `app.use(helmet({`
        // and the next `app.use(`.
        const helmetStart = serverJs.indexOf('helmet({');
        expect(helmetStart).toBeGreaterThan(0);
        const helmetEnd = serverJs.indexOf("}));", helmetStart);
        expect(helmetEnd).toBeGreaterThan(helmetStart);
        const helmetBlock = serverJs.slice(helmetStart, helmetEnd);
        expect(helmetBlock).not.toMatch(/'unsafe-eval'/);
    });

    test('production scriptSrc has no unsafe-* tokens', () => {
        // The ternary lives on one line; split on `:` and the prod branch
        // is the part between `?` and `:`. Permissive grep — we just
        // want to confirm no unsafe-* on the prod arm.
        const ternaryMatch = serverJs.match(
            /scriptSrc:\s*isProduction\s*\?\s*(\[[^\]]+\])\s*:\s*(\[[^\]]+\])/
        );
        expect(ternaryMatch).toBeTruthy();
        const prodArr = ternaryMatch[1];
        expect(prodArr).not.toMatch(/'unsafe-inline'/);
        expect(prodArr).not.toMatch(/'unsafe-eval'/);
    });

    // [1A-FU-S-M2] helmet config also routes CSP violations to the API.
    test('helmet directives include reportUri pointing at /api/csp-report', () => {
        const helmetStart = serverJs.indexOf('helmet({');
        const helmetEnd = serverJs.indexOf("}));", helmetStart);
        const helmetBlock = serverJs.slice(helmetStart, helmetEnd);
        expect(helmetBlock).toMatch(/reportUri:\s*\[\s*['"]\/api\/csp-report['"]\s*\]/);
    });
});

// [AUD-027] (a) X-XSS-Protection is retired: OWASP recommends "0" because the
// legacy auditor in older browsers is itself an XS-Leak / filter-bypass vector,
// and modern browsers ignore the header — CSP is the real defence.
describe('[AUD-027] X-XSS-Protection disabled per OWASP (value "0")', () => {
    const confs = [
        'nginx-config/nginx.production.conf',
        'nginx-config/nginx.dev.conf'
    ];
    test.each(confs)('%s sets X-XSS-Protection "0", never the legacy "1; mode=block"', (file) => {
        const conf = read(file);
        expect(conf).toMatch(/add_header\s+X-XSS-Protection\s+"0"/);
        expect(conf).not.toMatch(/X-XSS-Protection\s+"1;\s*mode=block"/);
    });
});

// [AUD-027] (b) helmet's app-level CSP must mirror the stricter edge CSP — a
// blanket `https:` on style-src/font-src is wider than the edge
// (fonts.googleapis.com / fonts.gstatic.com) and is a silent drift source.
describe('[AUD-027] helmet CSP mirrors the edge (no blanket https: on style/font-src)', () => {
    const serverJs = read('src/server.js');
    function directive(name) {
        const m = serverJs.match(new RegExp(name + ':\\s*(\\[[^\\]]+\\])'));
        expect(m).toBeTruthy();
        return m[1];
    }
    test('styleSrc drops the bare https: token and keeps fonts.googleapis.com', () => {
        const styleSrc = directive('styleSrc');
        expect(styleSrc).not.toMatch(/["']https:["']/);
        expect(styleSrc).toMatch(/fonts\.googleapis\.com/);
    });
    test('fontSrc drops the bare https: token and keeps fonts.gstatic.com', () => {
        const fontSrc = directive('fontSrc');
        expect(fontSrc).not.toMatch(/["']https:["']/);
        expect(fontSrc).toMatch(/fonts\.gstatic\.com/);
    });
});
