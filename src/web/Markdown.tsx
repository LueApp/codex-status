import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { createContext, memo, useContext, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CopyButton } from './CopyButton.js';
import { remarkLatex } from './remark-latex.js';
import { useApiClient } from './ApiContext.js';
import { PreviewLink } from './PreviewLink.js';
import { remarkLocalLinks } from './remark-local-links.js';

export type ImageScope = { taskId: string } | { collectorId: string; sessionId: string };
const ImageScopeContext = createContext<ImageScope | undefined>(undefined);

function MarkdownImage({ alt, src }: { alt?: string; src?: string }) {
  const scope = useContext(ImageScopeContext);
  return (
    <ResponseImage
      key={`${JSON.stringify(scope)}:${src ?? ''}`}
      alt={alt}
      source={src}
      scope={scope}
    />
  );
}

function localImageSource(value: string) {
  return (
    !!value &&
    value.length <= 4000 &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value) &&
    !value.startsWith('//') &&
    !/[\0\r\n\\]/.test(value)
  );
}

function ImageViewer({ image, alt, onClose }: { image: string; alt: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [zoom, setZoom] = useState<number | null>(null);
  const [width, setWidth] = useState(0);
  const fittedImage = useRef<HTMLImageElement>(null);
  const [fitScale, setFitScale] = useState(1);
  useEffect(() => {
    const img = fittedImage.current;
    if (zoom !== null || !img || !width) return;
    const observer = new ResizeObserver(([entry]) => setFitScale(entry.contentRect.width / width));
    observer.observe(img);
    return () => observer.disconnect();
  }, [width, zoom]);
  const scale = zoom ?? fitScale;
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const closeViewer = () => {
    dialog.current?.close();
    onClose();
  };
  return createPortal(
    <dialog
      ref={dialog}
      className="image-viewer"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        closeViewer();
      }}
    >
      <header className="image-viewer-toolbar">
        <strong id={titleId}>{alt}</strong>
        <div className="image-viewer-controls" role="group" aria-label="Image zoom">
          <button type="button" aria-pressed={zoom === null} onClick={() => setZoom(null)}>
            Fit
          </button>
          <button type="button" aria-pressed={zoom === 1} onClick={() => setZoom(1)}>
            100%
          </button>
          <button
            type="button"
            aria-label="Zoom out"
            disabled={!width || scale <= 0.25}
            onClick={() => setZoom((Math.ceil(scale * 4) - 1) / 4)}
          >
            −
          </button>
          <span aria-live="polite">{zoom === null ? 'Fit' : `${Math.round(zoom * 100)}%`}</span>
          <button
            type="button"
            aria-label="Zoom in"
            disabled={!width || scale >= 4}
            onClick={() => setZoom((Math.floor(scale * 4) + 1) / 4)}
          >
            +
          </button>
        </div>
        <button type="button" onClick={closeViewer} aria-label="Close enlarged image">
          Close
        </button>
      </header>
      <div className="image-viewer-canvas">
        <img
          ref={fittedImage}
          src={image}
          alt={alt}
          className={zoom === null ? 'image-fit' : 'image-zoomed'}
          style={zoom === null || !width ? undefined : { width: width * zoom }}
          onLoad={(event) => setWidth(event.currentTarget.naturalWidth)}
        />
      </div>
    </dialog>,
    document.body,
  );
}

function EnlargeImage({ image, alt, label }: { image: string; alt: string; label: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <button type="button" className="enlarge-image" onClick={() => setExpanded(true)}>
        {label}
      </button>
      {expanded && <ImageViewer image={image} alt={alt} onClose={() => setExpanded(false)} />}
    </>
  );
}

function ResponseImage({
  source,
  alt,
  scope,
}: {
  source?: string;
  alt?: string;
  scope?: ImageScope;
}) {
  const { api, isAvailable } = useApiClient();
  const [image, setImage] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  if (!source || !scope || !localImageSource(source))
    return <span className="markdown-image">{alt || 'Image unavailable'}</span>;
  return (
    <span className="response-image">
      {image ? (
        <>
          <img src={image} alt={alt || 'Response image'} />
          <EnlargeImage image={image} alt={alt || 'Response image'} label="Enlarge image" />
        </>
      ) : (
        <button
          type="button"
          disabled={loading || !isAvailable()}
          onClick={() => {
            setLoading(true);
            setError('');
            void api<{ type: string; data: string }>('/api/response-image', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ source, scope }),
            })
              .then((result) => {
                if (
                  !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(result.type) ||
                  !/^[A-Za-z0-9+/]*={0,2}$/.test(result.data)
                )
                  throw new Error();
                setImage(`data:${result.type};base64,${result.data}`);
              })
              .catch(() =>
                setError('Image unavailable. Connect to the original machine and check the file.'),
              )
              .finally(() => setLoading(false));
          }}
        >
          {loading ? 'Loading image…' : `Show image${alt ? `: ${alt}` : ''}`}
        </button>
      )}
      {error && <span role="status">{error}</span>}
    </span>
  );
}

let mermaidInitialized = false;

function MermaidDiagram({ source }: { source: string }) {
  const id = `mermaid-${useId().replaceAll(':', '')}`;
  const [result, setResult] = useState<{ source: string; image?: string; failed?: boolean }>();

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
        if (active)
          setResult({
            source,
            image: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
          });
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
      {current?.image ? (
        <>
          <div className="mermaid-diagram">
            <img className="mermaid-image" src={current.image} alt="Mermaid diagram" />
          </div>
          <EnlargeImage image={current.image} alt="Mermaid diagram" label="Enlarge diagram" />
        </>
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
      {current?.image && (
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
export const Markdown = memo(
  function Markdown({
    children,
    inline = false,
    response = false,
    imageScope,
  }: {
    children: string;
    inline?: boolean;
    response?: boolean;
    imageScope?: ImageScope;
  }) {
    const Wrapper = inline ? 'span' : 'div';
    return (
      <Wrapper
        className={`${inline ? 'markdown-inline' : 'markdown-body'}${response ? ' response-reading' : ''}`}
      >
        <ImageScopeContext.Provider value={imageScope}>
          <ReactMarkdown
            remarkPlugins={
              inline
                ? [remarkGfm, remarkLocalLinks]
                : [remarkGfm, remarkMath, remarkLatex, remarkLocalLinks]
            }
            rehypePlugins={
              inline ? [] : [[rehypeKatex, { trust: false, maxExpand: 1000, maxSize: 20 }]]
            }
            allowedElements={inline ? ['strong', 'em', 'del', 'code', 'a', 'br', 'img'] : undefined}
            unwrapDisallowed={inline}
            urlTransform={(url, key) =>
              key === 'href'
                ? safeLink(url)
                : key === 'src' && localImageSource(url)
                  ? url
                  : undefined
            }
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
                href ? <PreviewLink href={href}>{children}</PreviewLink> : <span>{children}</span>,
              img: MarkdownImage,
              table: ({ children }) => (
                <div
                  className="markdown-table"
                  role="region"
                  aria-label="Markdown table"
                  tabIndex={0}
                >
                  <table>{children}</table>
                </div>
              ),
            }}
          >
            {inline ? children.slice(0, 500) : children}
          </ReactMarkdown>
        </ImageScopeContext.Provider>
      </Wrapper>
    );
  },
  (previous, next) =>
    previous.children === next.children &&
    previous.inline === next.inline &&
    previous.response === next.response &&
    JSON.stringify(previous.imageScope) === JSON.stringify(next.imageScope),
);
