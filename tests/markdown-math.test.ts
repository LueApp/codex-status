import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../src/web/Markdown.js';
import { preferenceFormula, qpFormula } from './fixtures/math.js';

const render = (children: string, inline = false) =>
  renderToStaticMarkup(createElement(Markdown, { children, inline }));

test('reply formulas support dollar and TeX delimiters with accessible math', () => {
  for (const source of [String.raw`$\alpha^2$`, String.raw`\(\alpha^2\)`]) {
    const html = render(`Before ${source} after.`);
    assert.match(html, /class="katex"/);
    assert.match(html, /<math xmlns="http:\/\/www.w3.org\/1998\/Math\/MathML"/);
    assert.match(html, /Before /);
    assert.match(html, / after\./);
    assert.doesNotMatch(html, /katex-display|katex-error/);
  }
  for (const source of ['$$\nx^2\n$$', String.raw`\[x^2\]`, '```math\nx^2\n```']) {
    const html = render(source);
    assert.match(html, /class="katex-display"/);
    assert.match(html, /aria-label="Math formula" tabindex="0"/);
    assert.doesNotMatch(html, /<pre|katex-error|Copy code/);
  }
});

test('the boxed QP preserves aligned rows, fractions, constraints and underbrace labels', () => {
  const html = render(`The QP solved at each iteration is:\n\n${qpFormula}`);
  assert.match(html, /class="katex-display"/);
  assert.match(html, /<mtable/);
  assert.match(html, /<mfrac>/);
  assert.match(html, /<munder>/);
  assert.match(html, /reduce\s+hand-pose\s+errors/);
  assert.match(html, /shared-object\s+coupling\s+only/);
  assert.match(html, /subject\s+to/);
  assert.doesNotMatch(html, /katex-error/);
});

test('display math takes precedence over Markdown headings and lists inside the formula', () => {
  const html = render(`The combined preference:\n\n${preferenceFormula}\n\n**Larger is better.**`);
  assert.equal(html.match(/class="katex-display"/g)?.length, 1);
  assert.match(html, /<mo>=<\/mo>/);
  assert.match(html, /<mo>\+<\/mo>/);
  assert.match(html, /<strong>Larger is better\.<\/strong>/);
  assert.doesNotMatch(html, /katex-error|<(?:h1|h2|ul|li)\b/);
});

test('display blocks preserve container boundaries, line endings and surrounding paragraphs', () => {
  for (const source of [
    `Before\n${preferenceFormula}\nAfter`,
    `Before\n\n${preferenceFormula.replaceAll('\n', '\r\n')}  \n\nAfter`,
    `Before\n\n${preferenceFormula
      .split('\n')
      .map((line) => '> ' + line)
      .join('\n')}\n\nAfter`,
    `Before\n\n- Formula:\n\n${preferenceFormula
      .split('\n')
      .map((line) => '  ' + line)
      .join('\n')}\n\nAfter`,
    'Before\n\n' +
      String.raw`\[x
-
y
+ z
> 0\]` +
      '\n\nAfter',
  ]) {
    const html = render(source);
    assert.equal(html.match(/class="katex-display"/g)?.length, 1);
    assert.match(html, /<p>Before<\/p>/);
    assert.match(html, /<p>After<\/p>/);
    assert.doesNotMatch(html, /katex-error|<h[12]\b|<hr/);
  }
});

test('display block recognition preserves literal code and incomplete streamed replies', () => {
  for (const source of [
    '```tex\n' + preferenceFormula + '\n```',
    preferenceFormula
      .split('\n')
      .map((line) => '    ' + line)
      .join('\n'),
  ]) {
    const html = render(source);
    assert.ok(html.includes(preferenceFormula));
    assert.doesNotMatch(html, /class="katex/);
  }
  const partial = render(preferenceFormula.slice(0, -2) + '\n\n**After**');
  assert.doesNotMatch(partial, /class="katex/);
  assert.match(partial, /<strong>After<\/strong>/);
});

test('math parsing leaves code, escaped delimiters, links and compact previews alone', () => {
  const literal = String.raw`\(x_1\) \[y^2\] $z$`;
  for (const source of ['`' + literal + '`', '```tex\n' + literal + '\n```', '    ' + literal]) {
    const html = render(source);
    assert.ok(html.includes(literal));
    assert.doesNotMatch(html, /class="katex/);
  }
  const escaped = render(String.raw`\\(literal\\) and \$5.00`);
  assert.doesNotMatch(escaped, /class="katex/);
  assert.match(escaped, /\$5\.00/);
  const link = render(String.raw`[Docs](https://example.com/\(math\))`);
  assert.match(link, /href="https:\/\/example.com\/\(math\)"/);
  assert.doesNotMatch(link, /class="katex/);
  const compact = render(String.raw`**Result**: $x^2$ and \(y\)`, true);
  assert.match(compact, /<strong>Result<\/strong>/);
  assert.doesNotMatch(compact, /class="katex|<(?:div|p|math)\b/);
});

test('TeX formulas work in lists, blockquotes, tables and alongside other Markdown', () => {
  const html = render(String.raw`- **Variable** \(q_{\min}\)

> \[x+y\]

| Symbol | Meaning |
| --- | --- |
| \(\alpha\) | A weight |`);
  assert.equal(html.match(/class="katex"/g)?.length, 3);
  assert.match(html, /<strong>Variable<\/strong>/);
  assert.match(html, /<blockquote>/);
  assert.match(html, /<table>/);
  assert.doesNotMatch(html, /katex-error/);
});

test('invalid or incomplete math stays readable without consuming later paragraphs', () => {
  const html = render(String.raw`\[\frac{1}{\]` + '\n\n**Still readable**');
  assert.match(html, /class="katex-error"/);
  assert.ok(html.includes(String.raw`\frac{1}{`));
  assert.match(html, /<strong>Still readable<\/strong>/);
  const partial = render(String.raw`An unfinished \(x` + '\n\n**Next paragraph**');
  assert.doesNotMatch(partial, /class="katex/);
  assert.match(partial, /<strong>Next paragraph<\/strong>/);
  const blank = render(String.raw`\[x` + '\n\n' + String.raw`y\]`);
  assert.doesNotMatch(blank, /class="katex/);
});

test('math cannot introduce trusted HTML, external images or unsafe links', () => {
  const html = render(String.raw`$\href{javascript:alert(1)}{click}$

$\includegraphics{https://tracker.invalid/pixel}$

$\htmlStyle{background:url(https://tracker.invalid/pixel)}{x}$

\[\frac{<script>alert(1)</script>}{\]`);
  assert.doesNotMatch(html, /<(?:img|script|iframe)\b/);
  assert.doesNotMatch(html, /(?:href|src)="(?:javascript:|https:\/\/tracker)/);
  assert.doesNotMatch(html, /style="[^"]*url\(/);
});
