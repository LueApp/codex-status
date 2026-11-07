import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { memo, useEffect, useId, useState } from 'react';
import { CopyButton } from './CopyButton.js';
import { remarkLatex } from './remark-latex.js';

let mermaidInitialized = false;

function MermaidDiagram({ source }: { source: string }) {
  const id = `mermaid-${useId().replaceAll(':', '')}`;
  const [result, setResult] = useState<{ source: string; svg?: string; failed?: boolean }>();

  useEffect(() => {
    let active = true;
    void import('mermaid')
      .then(async ({ default: mermaid }) => {
        if (!mermaidInitialized) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme: 'base',
            htmlLabels: false,
            flowchart: { useMaxWidth: false },
          });
          mermaidInitialized = true;
        }
        const { svg } = await mermaid.render(id, source);
        if (active) setResult({ source, svg });
      })
      .catch(() => {
        if (active) setResult({ source, failed: true });
      });
    return () => {
      active = false;
    };
  }, [id, source]);

  const current = result?.source === source ? result : undefined;
  return (
    <figure className="mermaid-block">
      {current?.svg ? (
        <div className="mermaid-diagram">
          <img
            className="mermaid-image"
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(current.svg)}`}
            alt="Mermaid diagram"
          />
        </div>
      ) : (
        <>
          {current?.failed ? (
            <p className="mermaid-error" role="status">
              This diagram could not be rendered. Its source is shown below.
            </p>
          ) : (
            <p className="mermaid-loading" role="status">
              Rendering diagram…
            </p>
          )}
          <pre className="mermaid-source">
            <code>{source}</code>
          </pre>
        </>
      )}
      {current?.svg && (
        <details className="mermaid-source-details">
          <summary>View diagram source</summary>
          <pre className="mermaid-source">
            <code>{source}</code>
          </pre>
        </details>
      )}
    </figure>
  );
}

function MermaidCode({ source }: { source: string }) {
  return <MermaidDiagram source={source} />;
}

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
  response = false,
}: {
  children: string;
  inline?: boolean;
  response?: boolean;
}) {
  const Wrapper = inline ? 'span' : 'div';
  return (
    <Wrapper
      className={`${inline ? 'markdown-inline' : 'markdown-body'}${response ? ' response-reading' : ''}`}
    >
      <ReactMarkdown
        remarkPlugins={inline ? [remarkGfm] : [remarkGfm, remarkMath, remarkLatex]}
        rehypePlugins={
          inline ? [] : [[rehypeKatex, { trust: false, maxExpand: 1000, maxSize: 20 }]]
        }
        allowedElements={inline ? ['strong', 'em', 'del', 'code', 'a', 'br', 'img'] : undefined}
        unwrapDisallowed={inline}
        urlTransform={(url, key) => (key === 'href' ? safeLink(url) : undefined)}
        components={{
          span: ({ className, children, node: _node, ...props }) => (
            <span
              {...props}
              className={className}
              {...(className?.split(/\s+/).includes('katex-display')
                ? { role: 'region', 'aria-label': 'Math formula', tabIndex: 0 }
                : {})}
            >
              {children}
            </span>
          ),
          code: ({ className, children, node: _node, ...props }) => {
            if (!inline && className?.split(/\s+/).includes('language-mermaid')) {
              return <MermaidCode source={String(children).replace(/\n$/, '')} />;
            }
            return (
              <code className={className} {...props}>
                {children}
              </code>
            );
          },
          pre: ({ children, node, ...props }) => {
            const code = node?.children.find(
              (child) => child.type === 'element' && child.tagName === 'code',
            );
            if (!code || code.type !== 'element') return <pre {...props}>{children}</pre>;
            const classes = code.properties.className;
            const language = Array.isArray(classes)
              ? classes.find((name) => typeof name === 'string' && name.startsWith('language-'))
              : undefined;
            if (language === 'language-mermaid') return children;
            // Markdown adds a final newline to code nodes. Omit that terminator so
            // pasting a single command does not also submit it in a terminal.
            const source = code.children
              .map((child) => (child.type === 'text' ? child.value : ''))
              .join('')
              .replace(/\n$/, '');
            return (
              <div className="markdown-code-block">
                <div className="code-block-toolbar">
                  <CopyButton text={source} />
                </div>
                <pre {...props}>{children}</pre>
              </div>
            );
          },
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
