import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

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
export function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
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
        {children}
      </ReactMarkdown>
    </div>
  );
}
