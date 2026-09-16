import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { memo } from 'react';

function safeLink(value: string) {
  if (value.startsWith('#')) return value;
  try {
    const url = new URL(value);
    if (url.username || url.password) return undefined;
    if (['https:', 'http:', 'mailto:'].includes(url.protocol)) return value;
  } catch {
    /* Local file paths are labels, not browser navigation targets. */
  }
  return undefined;
}

// No raw-HTML plugin, no remote image fetches, and an explicit link protocol list.
// Command output/errors are deliberately rendered by the existing plain-text views.
export const Markdown = memo(function Markdown({
  children,
  inline = false,
}: {
  children: string;
  inline?: boolean;
}) {
  const Wrapper = inline ? 'span' : 'div';
  return (
    <Wrapper className={inline ? 'markdown-inline' : 'markdown-body'}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        allowedElements={inline ? ['strong', 'em', 'del', 'code', 'a', 'br', 'img'] : undefined}
        unwrapDisallowed={inline}
        urlTransform={(url, key) => (key === 'href' ? safeLink(url) : undefined)}
        components={{
          a: ({ href, children }) =>
            href ? (
              <a
                href={href}
                target={href.startsWith('#') ? undefined : '_blank'}
                rel="noopener noreferrer"
              >
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
          img: ({ alt }) => <span className="markdown-image">{alt || 'Image omitted'}</span>,
          table: ({ children }) => (
            <div className="markdown-table" role="region" aria-label="Markdown table" tabIndex={0}>
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {inline ? children.slice(0, 500) : children}
      </ReactMarkdown>
    </Wrapper>
  );
});
