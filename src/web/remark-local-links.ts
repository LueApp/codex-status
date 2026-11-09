import type { Root, RootContent } from 'mdast';
import { localhostURL } from '../shared/preview.js';

// GFM already links http:// URLs. Recognize bare localhost:port links in prose too.
export function remarkLocalLinks() {
  return (tree: Root) => {
    const walk = (parent: { children: RootContent[] }) => {
      parent.children = parent.children.flatMap((node): RootContent[] => {
        if (node.type === 'inlineCode') {
          const url = localhostURL(node.value);
          return url ? [{ type: 'link', url: url.href, children: [node] }] : [node];
        }
        if (['link', 'linkReference', 'code', 'inlineCode', 'html'].includes(node.type))
          return [node];
        if (node.type !== 'text') {
          if ('children' in node) walk(node as { children: RootContent[] });
          return [node];
        }
        const parts: RootContent[] = [];
        let start = 0;
        const pattern = /(?<![\w./:-])(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}(?:\/[^\s<>]*)?/g;
        for (const match of node.value.matchAll(pattern)) {
          const text = match[0].replace(/[.,;!]+$/, '');
          if (match.index! > start)
            parts.push({ type: 'text', value: node.value.slice(start, match.index) });
          parts.push({
            type: 'link',
            url: `http://${text}`,
            children: [{ type: 'text', value: text }],
          });
          start = match.index! + text.length;
        }
        if (!parts.length) return [node];
        if (start < node.value.length) parts.push({ type: 'text', value: node.value.slice(start) });
        return parts;
      });
    };
    walk(tree);
  };
}
