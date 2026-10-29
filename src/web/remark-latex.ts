import type { Root } from 'mdast';
import type { Construct, State } from 'micromark-util-types';
import type { Plugin } from 'unified';
import type {} from 'remark-parse';

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    latexMath: 'latexMath';
    latexMathFlow: 'latexMathFlow';
    latexMathMarker: 'latexMathMarker';
    latexMathData: 'latexMathData';
  }
}

// Parse TeX delimiters before Markdown consumes their backslashes. A syntax
// extension leaves code spans, fenced/indented code and link URLs untouched.
function latexMath(flow = false): Construct {
  const tokenType = flow ? 'latexMathFlow' : 'latexMath';
  return {
    name: tokenType,
    concrete: flow,
    tokenize(effects, ok, nok) {
      const self = this;
      let close: number;
      let lineStart = false;
      const start: State = (code) => {
        effects.enter(tokenType);
        effects.enter('latexMathMarker');
        effects.consume(code);
        return open;
      };
      const open: State = (code) => {
        if (code !== 40 && code !== 91) return nok(code);
        if (flow && code !== 91) return nok(code);
        close = code === 40 ? 41 : 93;
        effects.consume(code);
        effects.exit('latexMathMarker');
        return flow && self.interrupt ? interruptAfterOpen : between;
      };
      const interruptAfterOpen: State = (code) => {
        if (code === null || code === -5 || code === -4 || code === -3) return ok(code);
        if (code !== 32 && code !== -2 && code !== -1) return nok(code);
        effects.consume(code);
        return interruptAfterOpen;
      };
      const between: State = (code) => {
        if (code === null) return nok(code);
        if (flow && self.parser.lazy[self.now().line]) return nok(code);
        if (code === -5 || code === -4 || code === -3) {
          // Do not swallow later paragraphs when a streamed formula is incomplete.
          if (lineStart) return nok(code);
          lineStart = true;
          effects.enter('lineEnding');
          effects.consume(code);
          effects.exit('lineEnding');
          return between;
        }
        effects.enter('latexMathData');
        return inside(code);
      };
      const inside: State = (code) => {
        if (code === null || code === -5 || code === -4 || code === -3) {
          effects.exit('latexMathData');
          return between(code);
        }
        if (code !== 32 && code !== -2 && code !== -1) lineStart = false;
        effects.consume(code);
        return code === 92 ? escaped : inside;
      };
      const escaped: State = (code) => {
        if (code === close) {
          effects.consume(code);
          if (flow) return afterClose;
          effects.exit('latexMathData');
          effects.exit(tokenType);
          return ok;
        }
        // A doubled backslash is a TeX row break, not a closing delimiter.
        if (code === 92) {
          effects.consume(code);
          return inside;
        }
        return inside(code);
      };
      const afterClose: State = (code) => {
        if (code === null || code === -5 || code === -4 || code === -3) {
          effects.exit('latexMathData');
          effects.exit(tokenType);
          return ok(code);
        }
        if (code !== 32 && code !== -2 && code !== -1) return nok(code);
        effects.consume(code);
        return afterClose;
      };
      return start;
    },
  };
}

export const remarkLatex: Plugin<[], Root> = function () {
  const data = this.data();
  // Display blocks must be recognized before Markdown flow constructs such as
  // setext headings ('=') and lists ('+'), not just during inline parsing.
  (data.micromarkExtensions ??= []).push({
    flow: { 92: latexMath(true) },
    text: { 92: latexMath() },
  });
  (data.fromMarkdownExtensions ??= []).push({
    enter: {
      latexMathFlow(token) {
        this.config.enter.latexMath.call(this, token);
      },
      latexMath(token) {
        const source = this.sliceSerialize(token).trimEnd();
        const value = source.slice(2, -2).trim();
        this.enter(
          {
            type: token.type === 'latexMathFlow' ? 'math' : 'inlineMath',
            value,
            data: {
              hName: 'span',
              hProperties: {
                className: [source[1] === '[' ? 'math-display' : 'math-inline'],
              },
              hChildren: [{ type: 'text', value }],
            },
          },
          token,
        );
        this.buffer();
      },
    },
    exit: {
      latexMathFlow(token) {
        this.config.exit.latexMath.call(this, token);
      },
      latexMath(token) {
        this.resume();
        this.exit(token);
      },
    },
  });
};
